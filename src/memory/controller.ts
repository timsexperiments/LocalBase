// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Memory admission for the system pool: reservations, the pressure hysteresis, and crediting what a
 * stopped runtime gives back. The host is sampled between steps, outside any critical section.
 */
import { Data, Effect, Semaphore } from "effect"
import { quoted } from "../termsafe/termsafe.ts"
import { AdmissionError, admissionError, type AdmissionDiagnostics, type AdmissionFields } from "./admission.ts"
import type { Demand } from "./estimate.ts"
import { footprintWith, hostHasNvidia, type HostProvider, type Snapshot, type Topology } from "./host.ts"
import { spawner } from "./process.ts"
import { systemBytes } from "./estimate.ts"
import {
  refusedForGood,
  type Reserve,
  reserveBytes,
  TIGHT_CRITICAL,
  leastFreeBytes,
  TIGHT_WARNING,
  tightBytes,
  WARNING_RESERVE_MULTIPLIER
} from "./machine.ts"

export const RECOVERY_SAMPLES = 3

export class ReservationExistsError extends Data.TaggedError("ReservationExistsError")<{ readonly runtime: string }> {
  override get message(): string {
    return `runtime ${quoted(this.runtime)} already has a memory reservation`
  }
}

interface Entry {
  /** pool bytes (unified, or host on a host-only pool) */
  readonly projected: number
  readonly accelerator: number
  /** It took part of the reserve. */
  readonly tight: boolean
  resident: boolean
  pid: number
  /** The sample epoch it became resident in: a sample that began earlier cannot show its memory. */
  residentAt: number
  /** Its last footprint: one that can't be read now counts as this. */
  held: number | undefined
  /** What was available just before it was admitted, and which change to the reservations that was. */
  readonly before: number
  readonly change: number
  /** What available memory fell by while it loaded; 0 when other runtimes changed meanwhile or it isn't known. */
  took: number
}

/** The pressure state after a sample. */
export interface Transition {
  readonly state: string
  readonly normalSamples: number
  readonly action: string
}

/** What one runtime holds. measuredBytes is -1 when there is no reading. */
export interface RuntimeMemory {
  readonly runtime: string
  readonly plannedBytes: number
  readonly measuredBytes: number
}

/** What admitting a demand would decide now, changing nothing. */
export interface AdmissionPreview {
  readonly requestedBytes: number
  readonly reserveBytes: number
  /**
   * What the releasing runtimes would free, less pending reservations; -1 when memory cannot be
   * measured.
   */
  readonly availableBytes: number
  /** The pool a refusal was decided on; "system" when admitted. */
  readonly poolId: string
  readonly err: AdmissionError | undefined
}

/** How often display reads sample the host, at most. */
const VIEW_TTL_MS = 1000

interface View {
  at: number
  readonly snap: Snapshot
  readonly measured: ReadonlyMap<string, number>
  /** the epoch this sample began in */
  readonly seen: number
}

/** Held from admission until the runtime exits. */
export class Reservation {
  constructor(
    private readonly c: Controller,
    readonly id: string,
    private readonly entry: Entry
  ) {}

  /**
   * Marks the runtime resident: loaded, so its memory shows in samples taken from now on. Until
   * then its demand counts as pending. Call it when the backend is ready, not when it is spawned.
   */
  materialize(pid: number): void {
    this.c.materialize(this.id, this.entry, pid)
  }

  /** The reserved pool projection (what releasing it frees from the admission ledger). */
  bytes(): number {
    return this.entry.projected
  }

  release(): void {
    this.c.release(this.id, this.entry)
  }
}

export interface ControllerOptions {
  readonly host: HostProvider
  readonly system: Reserve
  readonly bypass: boolean
  /** Measures a resident runtime's footprint: the host's own, else footprint. */
  readonly sampler: (pid: number, runtime: string) => Effect.Effect<number | undefined>
  /** Whether the host has an NVIDIA GPU. */
  readonly nvidia: () => boolean
}

/** Reserves memory for runtimes before they start. */
export class Controller {
  readonly host: HostProvider
  readonly system: Reserve
  readonly bypass: boolean
  private readonly sampler: (pid: number, runtime: string) => Effect.Effect<number | undefined>
  private readonly nvidia: () => boolean
  private readonly reservations = new Map<string, Entry>()
  /** advanced when a runtime becomes resident */
  private epoch = 0
  /** advanced when a runtime is admitted, becomes resident or is released */
  private changes = 0
  /** healthy | constrained | critical */
  private state = "healthy"
  private normalRun = 0
  private lastView: View | undefined
  private readonly viewLock = Semaphore.makeUnsafe(1)

  constructor(options: ControllerOptions) {
    this.host = options.host
    this.system = options.system
    this.bypass = options.bypass
    this.sampler = options.sampler
    this.nvidia = options.nvidia
  }

  static make(host: HostProvider, system: Reserve, bypass: boolean) {
    return Effect.gen(function* () {
      const sp = yield* spawner
      const sampler = host.footprint ?? footprintWith(sp)
      const nvidia = yield* hostHasNvidia(host, sp)
      return new Controller({ host, system, bypass, sampler, nvidia: () => nvidia })
    })
  }

  topology(): Topology {
    return this.host.topology()
  }

  /** What a demand counts for against this host's pool. */
  projected(d: Demand): number {
    return systemBytes(d, this.host.topology().unified)
  }

  /** The memory kept for the rest of the computer. */
  reserveBytes(): number {
    return reserveBytes(this.system, this.host.topology().systemCapacity)
  }

  /** Whether a demand may leave less than the reserve. */
  mayTakeReserve(d: Demand): boolean {
    return d.tight === true && this.host.reportsPressure === true
  }

  /** What must stay free beside a load that may take from the reserve. */
  leastFreeBytes(): number {
    return leastFreeBytes(this.host, this.reserveBytes())
  }

  /** What must stay free beside a demand. */
  private keptBytes(d: Demand): number {
    return d.tight === true ? this.leastFreeBytes() : this.reserveBytes()
  }

  /** How short of memory the computer is with this much available: normal, constrained, critical or unknown. */
  private pressureAt(reported: string, available: number): string {
    if (available < 0) return "unknown"
    const reserve = this.reserveBytes()
    if (this.host.reportsPressure !== true) {
      if (reported !== "normal") return reported
      if (available < reserve) return "critical"
      return available < reserve * WARNING_RESERVE_MULTIPLIER ? "constrained" : "normal"
    }
    if (reported === "critical" || available < tightBytes(reserve, TIGHT_CRITICAL)) return "critical"
    if (reported === "unknown") return reported
    // macOS can warn with plenty free, so its warning counts only once the reserve is in use.
    const warned = reported !== "normal" && available < reserve
    return warned || available < tightBytes(reserve, TIGHT_WARNING) ? "constrained" : "normal"
  }

  /** Whether a loaded or starting runtime took part of the reserve. */
  tight(): boolean {
    return [...this.reservations.values()].some((r) => r.tight)
  }

  /** @internal Reservation.materialize */
  materialize(id: string, entry: Entry, pid: number): void {
    if (this.reservations.get(id) !== entry) return
    this.epoch++
    this.changes++
    entry.resident = true
    entry.pid = pid
    entry.residentAt = this.epoch
  }

  /** @internal Reservation.release */
  release(id: string, entry: Entry): void {
    if (this.reservations.get(id) !== entry) return
    this.changes++
    this.reservations.delete(id)
  }

  /** Admits a runtime, or fails with the refusal. */
  reserve(id: string, d: Demand): Effect.Effect<Reservation, AdmissionError | ReservationExistsError> {
    const self = this
    return Effect.gen(function* () {
      const measured = yield* self.sampleResident(() => self.host.reportsPressure === true)
      const seen = self.epoch
      const snap = yield* self.host.snapshot
      if (self.reservations.has(id)) return yield* new ReservationExistsError({ runtime: id })
      if (!self.bypass) {
        const err = self.evaluate(d, snap, new Set(), measured, seen)
        if (err !== undefined) return yield* err
      }
      const entry: Entry = {
        projected: self.projected(d),
        accelerator: d.acceleratorBytes,
        tight: self.mayTakeReserve(d),
        resident: false,
        pid: 0,
        residentAt: 0,
        held: undefined,
        before: snap.available,
        change: ++self.changes,
        took: 0
      }
      self.reservations.set(id, entry)
      return new Reservation(self, id, entry)
    })
  }

  /** The resident runtimes' footprints, by id, for those `which` selects (unified hosts only). */
  private sampleResident(which: (id: string) => boolean): Effect.Effect<Map<string, number>> {
    return Effect.suspend(() => {
      const measured = new Map<string, number>()
      if (!this.host.topology().unified) return Effect.succeed(measured)
      const loaded = [...this.reservations].filter(([id, r]) => which(id) && r.resident && r.pid > 0)
      return Effect.forEach(
        loaded,
        ([id, r]) =>
          Effect.map(this.sampler(r.pid, id), (b) => {
            r.held = b ?? r.held
            if (r.held !== undefined) measured.set(id, r.held)
          }),
        { concurrency: "unbounded" }
      ).pipe(Effect.as(measured))
    })
  }

  /**
   * Evaluates d as if the releasing runtimes had stopped, without reserving. A resident releasing
   * runtime is credited at min(projection, sampled footprint) on unified hosts: crediting the
   * whole projection let a switch pass here, stop the current model, then fail.
   */
  checkAdmission(d: Demand, releasing: ReadonlyArray<string> = []): Effect.Effect<void, AdmissionError> {
    if (this.bypass) return Effect.void
    const rel = new Set(releasing)
    const self = this
    return Effect.gen(function* () {
      const measured = yield* self.sampleResident((id) => rel.has(id) || self.host.reportsPressure === true)
      const seen = self.epoch
      const snap = yield* self.host.snapshot
      const err = self.evaluate(d, snap, rel, measured, seen)
      if (err !== undefined) return yield* err
    })
  }

  /** Records what available memory fell by while a runtime loaded, for checkRegrowth. Call it once that is resident. */
  noteLoaded(id: string): Effect.Effect<void> {
    return Effect.map(this.host.snapshot, (snap) => {
      const entry = this.reservations.get(id)
      if (entry === undefined || entry.before < 0 || snap.available < 0) return
      // Its own step to resident is the one change expected. Another runtime still loading takes memory too.
      const alone = this.changes === entry.change + 1 && [...this.reservations.values()].every((r) => r.resident)
      entry.took = alone ? Math.max(0, entry.before - snap.available) : 0
    })
  }

  /**
   * Whether d fits once the runtime id has stopped, with the bytes that should then be available. It is credited at
   * most what noteLoaded saw it take: a footprint also counts what a stop doesn't make available, such as a mapped
   * model file and pages the system already counts as inactive.
   */
  checkRegrowth(d: Demand, id: string): Effect.Effect<number, AdmissionError> {
    if (this.bypass) return Effect.succeed(Infinity)
    const self = this
    return Effect.gen(function* () {
      const measured = yield* self.sampleResident((r) => r === id || self.host.reportsPressure === true)
      const seen = self.epoch
      const snap = yield* self.host.snapshot
      const entry = self.reservations.get(id)
      const returned = entry === undefined ? 0 : Math.min(entry.projected, entry.took, measured.get(id) ?? Infinity)
      measured.set(id, returned)
      const err = self.evaluate(d, snap, new Set([id]), measured, seen)
      if (err !== undefined) return yield* err
      return snap.available + returned
    })
  }

  /**
   * The reservations as evaluate counts them. seen is the epoch of the sample they are judged against.
   * growth is what the loaded runtimes were admitted for and don't hold yet, such as an empty prompt cache;
   * all of it for one that was never measured.
   */
  private ledger(
    releasing: ReadonlySet<string>,
    measured: ReadonlyMap<string, number>,
    seen: number
  ): { readonly pending: number; readonly freed: number; readonly resident: number; readonly growth: number } {
    let growth = 0
    let pending = 0
    let freed = 0
    let resident = 0
    for (const [id, r] of this.reservations) {
      const inSample = r.resident && r.residentAt <= seen
      if (releasing.has(id)) {
        if (inSample) {
          const m = measured.get(id)
          freed += m === undefined ? r.projected : Math.min(r.projected, m)
        }
        continue
      }
      resident += r.accelerator
      if (!inSample) pending += r.projected
      else growth += Math.max(0, r.projected - (measured.get(id) ?? 0))
    }
    return { pending, freed, resident, growth }
  }

  private evaluate(
    d: Demand,
    snap: Snapshot,
    releasing: ReadonlySet<string>,
    measured: ReadonlyMap<string, number>,
    seen: number
  ): AdmissionError | undefined {
    const topo = this.host.topology()
    const req = this.projected(d)
    const { freed, resident, growth, ...counted } = this.ledger(releasing, measured, seen)
    // The loaded models may still grow to their plans, and must then leave at least what a tight load leaves.
    const least = this.leastFreeBytes()
    const grown = this.host.reportsPressure === true && least + growth > this.keptBytes(d)
    const kept = grown ? least : this.keptBytes(d)
    const pending = counted.pending + (grown ? growth : 0)
    let base: Partial<AdmissionFields> = {
      poolId: "system",
      requestedBytes: req,
      reserveBytes: kept,
      confidence: d.confidence,
      nvidiaPresent: this.nvidia()
    }
    // reject attaches the figures behind the refusal.
    const reject = (f: Partial<AdmissionFields>): AdmissionError => {
      let reservedBytes = 0
      for (const [id, r] of this.reservations) if (!releasing.has(id)) reservedBytes += r.projected
      const pool = f.poolId ?? base.poolId ?? "system"
      return admissionError({
        ...base,
        ...f,
        reservedBytes,
        diagnostics: this.diagnose(pool, d, snap, freed, pending, kept)
      })
    }

    // Can never fit, even on an idle host.
    const limits = {
      unified: topo.unified,
      capacityBytes: topo.systemCapacity,
      gpuLimitBytes: topo.unified ? topo.gpuWorkingSetBytes : 0,
      leastFreeBytes: this.leastFreeBytes()
    }
    const never = refusedForGood(limits, d)
    if (never === "gpu") {
      return reject({
        reason: "accelerator-memory",
        poolId: "gpu-working-set",
        requestedBytes: d.acceleratorBytes,
        availableBytes: topo.gpuWorkingSetBytes,
        permanent: true,
        capacityBytes: topo.gpuWorkingSetBytes
      })
    }
    if (never === "memory") {
      return reject({
        reason: "system-memory",
        availableBytes: Math.max(0, topo.systemCapacity - limits.leastFreeBytes),
        permanent: true,
        capacityBytes: topo.systemCapacity
      })
    }
    // The GPU working-set cap applies to the sum of loaded runtimes.
    if (
      topo.unified &&
      topo.gpuWorkingSetBytes > 0 &&
      d.acceleratorBytes > 0 &&
      resident + d.acceleratorBytes > topo.gpuWorkingSetBytes
    ) {
      return reject({
        reason: "accelerator-memory",
        poolId: "gpu-working-set",
        requestedBytes: resident + d.acceleratorBytes,
        availableBytes: topo.gpuWorkingSetBytes
      })
    }
    if (this.state !== "healthy") return reject({ reason: "memory-pressure" })
    if (snap.available < 0 || snap.pressure === "unknown") return reject({ reason: "measurement-unavailable" })
    const avail = snap.available + freed
    base = { ...base, availableBytes: avail, pendingBytes: pending }
    if (this.pressureAt(snap.pressure, avail) !== "normal") return reject({ reason: "memory-pressure" })
    const left = Math.max(0, avail - pending) - req
    if (left < kept) return reject({ reason: "system-memory" })
    // The load itself would turn the system's warning into a shortage.
    if (this.pressureAt(snap.pressure, left) !== "normal" && this.mayTakeReserve(d)) {
      return reject({ reason: "memory-pressure" })
    }
    return undefined
  }

  /**
   * The figures for a refusal on pool: the sample (crediting releasing runtimes), the reserve and what
   * is pending.
   */
  private diagnose(
    pool: string,
    d: Demand,
    snap: Snapshot,
    freed: number,
    pending: number,
    reserve: number
  ): AdmissionDiagnostics {
    const g = {
      measuredAvailable: -1,
      reserve: -1,
      pending: -1,
      requested: this.projected(d),
      effectiveAvailable: -1,
      capturedAt: Date.now(),
      measuredPressure: "unknown",
      safetyState: this.state,
      recoverySamples: this.normalRun,
      confidence: d.confidence
    }
    if (pool !== "system") return { ...g, requested: d.acceleratorBytes }
    const measuredAvailable = snap.available >= 0 ? snap.available + freed : -1
    return {
      ...g,
      reserve,
      pending,
      measuredPressure: snap.pressure,
      measuredAvailable,
      effectiveAvailable: snap.available >= 0 ? Math.max(0, measuredAvailable - pending) : -1
    }
  }

  /** Samples the host and advances the pressure hysteresis. */
  poll(): Effect.Effect<Transition> {
    if (this.bypass) return Effect.sync(() => this.transition())
    return Effect.map(this.host.snapshot, (snap) => {
      switch (this.pressureAt(snap.pressure, snap.available)) {
        case "unknown":
          this.normalRun = 0
          break
        case "critical":
          this.state = "critical"
          this.normalRun = 0
          break
        case "constrained":
          if (this.state !== "critical") this.state = "constrained"
          this.normalRun = 0
          break
        default:
          if (this.state !== "healthy") {
            this.normalRun++
            if (this.normalRun >= RECOVERY_SAMPLES) {
              this.state = "healthy"
              this.normalRun = 0
            }
          }
      }
      return this.transition()
    })
  }

  private transition(): Transition {
    const action = this.state === "critical" ? "emergency-stop" : this.state === "constrained" ? "constrain" : "allow"
    return { state: this.state, normalSamples: this.normalRun, action }
  }

  /**
   * The shared display reading of the host and resident runtimes, at most once a second however
   * many pages poll it (it may spawn a process). Admission reads its own, always fresh.
   */
  private reading(): Effect.Effect<View> {
    return Semaphore.withPermit(
      this.viewLock,
      Effect.suspend(() => {
        const last = this.lastView
        if (last !== undefined && Date.now() - last.at < VIEW_TTL_MS) return Effect.succeed(last)
        const seen = this.epoch
        const self = this
        return Effect.gen(function* () {
          const snap = yield* self.host.snapshot
          const measured = yield* self.sampleResident(() => true)
          const v: View = { at: Date.now(), snap, measured, seen }
          self.lastView = v
          return v
        })
      })
    )
  }

  /** Host memory for display (the shared reading). */
  snapshot(): Effect.Effect<Snapshot> {
    return Effect.map(this.reading(), (v) => v.snap)
  }

  /** Every reservation, by runtime, from the shared reading. */
  runtimes(): Effect.Effect<Array<RuntimeMemory>> {
    return Effect.map(this.reading(), (v) => {
      const out: Array<RuntimeMemory> = []
      for (const [id, r] of this.reservations) {
        const m = v.measured.get(id)
        out.push({ runtime: id, plannedBytes: r.projected, measuredBytes: m !== undefined && r.resident ? m : -1 })
      }
      return out.sort((a, b) => (a.runtime < b.runtime ? -1 : a.runtime > b.runtime ? 1 : 0))
    })
  }

  /** The state admission refuses on (healthy, constrained or critical). */
  pressureState(): string {
    return this.state
  }

  /**
   * Memory has recovered while admission still refuses for pressure: the state is not healthy and
   * normal samples are counting toward recovery. It ends when the state does.
   */
  settling(): boolean {
    return this.state !== "healthy" && this.normalRun > 0
  }

  /**
   * What admitting d would decide now, on the shared reading, changing nothing. It runs the same
   * evaluate as a real admission, so its verdict and figures cannot drift from a refusal's.
   */
  preview(d: Demand, releasing: ReadonlyArray<string> = []): Effect.Effect<AdmissionPreview> {
    const rel = new Set(releasing)
    return Effect.map(this.reading(), (v) => {
      let p: AdmissionPreview = {
        requestedBytes: this.projected(d),
        reserveBytes: this.keptBytes(d),
        availableBytes: -1,
        poolId: "system",
        err: undefined
      }
      if (v.snap.available >= 0) {
        const { pending, freed } = this.ledger(rel, v.measured, v.seen)
        p = { ...p, availableBytes: Math.max(0, v.snap.available + freed - pending) }
      }
      if (!this.bypass) {
        const err = this.evaluate(d, v.snap, rel, v.measured, v.seen)
        if (err !== undefined) {
          // A refusal's own figures: a GPU refusal counts accelerator bytes against the GPU limit.
          p = {
            ...p,
            err,
            requestedBytes: err.requestedBytes,
            poolId: err.poolId,
            ...(err.permanent || err.availableBytes > 0 ? { availableBytes: err.availableBytes } : {})
          }
        }
      }
      return p
    })
  }

  /**
   * What the system pool could admit now, after the reserve and pending reservations, crediting
   * the releasing runtimes as checkAdmission does. -1 when memory cannot be measured.
   */
  headroom(releasing: ReadonlyArray<string> = []): Effect.Effect<number> {
    const rel = new Set(releasing)
    return Effect.map(this.host.snapshot, (snap) => {
      if (snap.available < 0) return -1
      const reserve = this.reserveBytes()
      let freed = 0
      let pending = 0
      for (const [id, r] of this.reservations) {
        if (rel.has(id) && r.resident) freed += r.projected
        else if (!rel.has(id) && !r.resident) pending += r.projected
      }
      return Math.max(0, snap.available + freed - pending - reserve)
    })
  }

  /** The admission ledger: each runtime's reserved bytes (its pool projection), resident or not. */
  reserved(): ReadonlyMap<string, number> {
    return new Map([...this.reservations].map(([id, r]) => [id, r.projected]))
  }
}

export { AdmissionError }
