// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Memory admission (internal/memory/controller.go): the TS MemorySafetyController for one system
 * pool. Runtimes reserve memory before they start; a reservation is pending until the runtime is
 * resident (its memory shows in samples taken from then on); pressure hysteresis refuses starts
 * while the host recovers.
 *
 * Bookkeeping happens in synchronous steps, so it is atomic on the JS thread. A host sample runs
 * between steps, as Go samples outside its lock.
 */
import { Data, Effect, Semaphore } from "effect"
import { goQuote } from "../termsafe/termsafe.ts"
import { AdmissionError, admissionError, type AdmissionDiagnostics, type AdmissionFields } from "./admission.ts"
import type { Demand } from "./estimate.ts"
import { footprintWith, type HostProvider, type Snapshot, type Topology } from "./host.ts"
import { spawner } from "./process.ts"
import { nvidiaPresentWith } from "./specs.ts"
import { GIB } from "./estimate.ts"

/** A pool reserve: max(percent of capacity, minimum GiB). */
export interface Reserve {
  readonly percent: number
  readonly minimumGB: number
}

/** The reserve in bytes for a pool of this capacity. */
export const reserveBytes = (r: Reserve, capacity: number): number =>
  Math.max(Math.ceil(r.minimumGB * GIB), Math.floor((capacity * r.percent) / 100))

export const WARNING_RESERVE_MULTIPLIER = 1.25
export const RECOVERY_SAMPLES = 3

/** A second reservation for the same runtime. */
export class ReservationExistsError extends Data.TaggedError("ReservationExistsError")<{ readonly runtime: string }> {
  override get message(): string {
    return `runtime ${goQuote(this.runtime)} already has a memory reservation`
  }
}

interface Entry {
  /** pool bytes (unified, or host on a host-only pool) */
  readonly projected: number
  readonly accelerator: number
  resident: boolean
  pid: number
  /** The sample epoch it became resident in: a sample that began earlier cannot show its memory. */
  residentAt: number
}

/**
 * The pressure state after a sample (TS MemorySafetyTransition): the hysteresis state (healthy,
 * constrained or critical), the consecutive normal samples toward recovery, and the action (allow,
 * constrain or emergency-stop).
 */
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
  readonly sampler: (pid: number) => Effect.Effect<number | undefined>
  /** Whether the host has an NVIDIA GPU: the host's answer, else NVIDIAPresent. */
  readonly nvidia: () => boolean
}

/** Reserves memory for runtimes before they start. */
export class Controller {
  readonly host: HostProvider
  readonly system: Reserve
  readonly bypass: boolean
  private readonly sampler: (pid: number) => Effect.Effect<number | undefined>
  private readonly nvidia: () => boolean
  private readonly reservations = new Map<string, Entry>()
  /** advanced when a runtime becomes resident */
  private epoch = 0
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

  /**
   * The controller of host's memory (Go's NewController). Its sampler and its NVIDIA answer are
   * fixed here, from host, so they can't change while admission reads them.
   */
  static make(host: HostProvider, system: Reserve, bypass: boolean) {
    return Effect.gen(function* () {
      const sp = yield* spawner
      const sampler = host.footprint ?? footprintWith(sp)
      let nvidia = host.nvidiaPresent
      if (nvidia === undefined) {
        const present = yield* nvidiaPresentWith(sp)
        nvidia = () => present
      }
      return new Controller({ host, system, bypass, sampler, nvidia })
    })
  }

  topology(): Topology {
    return this.host.topology()
  }

  /** What a demand counts for against this host's pool. */
  projected(d: Demand): number {
    return this.host.topology().unified ? d.unifiedBytes : d.hostBytes
  }

  /** The memory kept for the rest of the computer. */
  reserveBytes(): number {
    return reserveBytes(this.system, this.host.topology().systemCapacity)
  }

  /** @internal Reservation.materialize */
  materialize(id: string, entry: Entry, pid: number): void {
    if (this.reservations.get(id) !== entry) return
    this.epoch++
    entry.resident = true
    entry.pid = pid
    entry.residentAt = this.epoch
  }

  /** @internal Reservation.release */
  release(id: string, entry: Entry): void {
    if (this.reservations.get(id) === entry) this.reservations.delete(id)
  }

  /** Admits a runtime, or fails with the refusal. */
  reserve(id: string, d: Demand): Effect.Effect<Reservation, AdmissionError | ReservationExistsError> {
    const self = this
    return Effect.gen(function* () {
      const seen = self.epoch
      const snap = yield* self.host.snapshot
      if (self.reservations.has(id)) return yield* new ReservationExistsError({ runtime: id })
      if (!self.bypass) {
        const err = self.evaluate(d, snap, new Set(), new Map(), seen)
        if (err !== undefined) return yield* err
      }
      const entry: Entry = {
        projected: self.projected(d),
        accelerator: d.acceleratorBytes,
        resident: false,
        pid: 0,
        residentAt: 0
      }
      self.reservations.set(id, entry)
      return new Reservation(self, id, entry)
    }).pipe(Effect.withSpan("memory.reserve"))
  }

  /** The resident runtimes' footprints, by id, for those `which` selects (unified hosts only). */
  private sampleResident(which: (id: string) => boolean): Effect.Effect<Map<string, number>> {
    return Effect.suspend(() => {
      const measured = new Map<string, number>()
      if (!this.host.topology().unified) return Effect.succeed(measured)
      const pids: Array<readonly [string, number]> = []
      for (const [id, r] of this.reservations) if (which(id) && r.resident && r.pid > 0) pids.push([id, r.pid])
      return Effect.forEach(pids, ([id, pid]) =>
        Effect.map(this.sampler(pid), (b) => {
          if (b !== undefined) measured.set(id, b)
        })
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
      const measured = yield* self.sampleResident((id) => rel.has(id))
      const seen = self.epoch
      const snap = yield* self.host.snapshot
      const err = self.evaluate(d, snap, rel, measured, seen)
      if (err !== undefined) return yield* err
    }).pipe(Effect.withSpan("memory.checkAdmission"))
  }

  /** The reservations as evaluate counts them. seen is the epoch of the sample they are judged against. */
  private ledger(
    releasing: ReadonlySet<string>,
    measured: ReadonlyMap<string, number>,
    seen: number
  ): { readonly pending: number; readonly freed: number; readonly resident: number } {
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
    }
    return { pending, freed, resident }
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
    const reserve = reserveBytes(this.system, topo.systemCapacity)
    let base: Partial<AdmissionFields> = {
      poolId: "system",
      requestedBytes: req,
      reserveBytes: reserve,
      confidence: d.confidence,
      nvidiaPresent: this.nvidia()
    }
    const { pending, freed, resident } = this.ledger(releasing, measured, seen)
    // reject attaches the figures behind the refusal (TS reject).
    const reject = (f: Partial<AdmissionFields>): AdmissionError => {
      let reservedBytes = 0
      for (const [id, r] of this.reservations) if (!releasing.has(id)) reservedBytes += r.projected
      const pool = f.poolId ?? base.poolId ?? "system"
      return admissionError({
        ...base,
        ...f,
        reservedBytes,
        diagnostics: this.diagnose(pool, d, snap, freed, pending, reserve)
      })
    }

    // Can never fit, even on an idle host.
    if (topo.unified && topo.gpuWorkingSetBytes > 0 && d.acceleratorBytes > topo.gpuWorkingSetBytes) {
      return reject({
        reason: "accelerator-memory",
        poolId: "gpu-working-set",
        requestedBytes: d.acceleratorBytes,
        availableBytes: topo.gpuWorkingSetBytes,
        permanent: true,
        capacityBytes: topo.gpuWorkingSetBytes
      })
    }
    if (topo.systemCapacity > 0 && req > Math.max(0, topo.systemCapacity - reserve)) {
      return reject({
        reason: "system-memory",
        availableBytes: Math.max(0, topo.systemCapacity - reserve),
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
    if (snap.pressure !== "normal" || avail < reserve * WARNING_RESERVE_MULTIPLIER) {
      return reject({ reason: "memory-pressure" })
    }
    if (Math.max(0, avail - pending) - req < reserve) return reject({ reason: "system-memory" })
    return undefined
  }

  /**
   * TS's rejection diagnostics for a refusal on pool: the sample (crediting releasing runtimes),
   * the pool's reserve, the pending demand and the request. The GPU working set is not a sampled
   * pool.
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
      const reserve = this.reserveBytes()
      let pressure = snap.pressure
      if (snap.available >= 0 && pressure === "normal") {
        if (snap.available < reserve) pressure = "critical"
        else if (snap.available < reserve * WARNING_RESERVE_MULTIPLIER) pressure = "constrained"
      }
      switch (pressure) {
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
    }).pipe(Effect.withSpan("memory.poll"))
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
      const reserve = this.reserveBytes()
      let p: AdmissionPreview = {
        requestedBytes: this.projected(d),
        reserveBytes: reserve,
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
