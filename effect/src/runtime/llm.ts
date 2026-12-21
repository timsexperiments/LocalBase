// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The LLM manager (internal/runtime llm.go, llm_queue.go, llm_backend.go, llm_switch.go,
 * unload.go, default_llm.go, placement.go, target.go's launch command): the one llama-server (or
 * chosen backend) the gateway runs, a FIFO queue in front of it, model switches with preflight,
 * settle and restore, memory admission, placement, peak sampling and the capability probe.
 *
 * Go guards its state with a mutex; here every state change is synchronous code on the JS thread,
 * so the same steps are atomic without one. Work Go runs in goroutines (a switch, a watch, a probe)
 * runs in fibers this manager tracks, so Close can wait for them.
 */
import { Context, Deferred, Effect, Exit, Fiber, Result } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { existsSync, statSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import type { Catalog } from "../catalog/catalog.ts"
import { installation } from "../catalog/download.ts"
import type { MemoryPeak } from "../catalog/annotations.ts"
import { isDecision, isEmbedding, name as specName, primary, type Spec, totalArtifactBytes } from "../catalog/spec.ts"
import { kvCacheBytes, readGeometrySync, type Geometry } from "../gguf/gguf.ts"
import { AdmissionError } from "../memory/admission.ts"
import { feedDemand } from "../memory/catalogEstimate.ts"
import { type AdmissionPreview, type Controller, ReservationExistsError } from "../memory/controller.ts"
import { type Demand, GIB, hostExtraBytes, launchShape, resolveShape } from "../memory/estimate.ts"
import type { GPUPool, GPUReservation } from "../memory/gpupool.ts"
import { footprint } from "../memory/host.ts"
import { check as checkPlacementLog } from "../placement/check.ts"
import {
  CPU_ONLY,
  type Device,
  DISCRETE,
  describe as describePlacement,
  loadModel,
  PlacementError,
  type Request as PlacementRequest,
  resolve as resolvePlacement,
  UNIFIED
} from "../placement/placement.ts"
import type { Config } from "../store/config.ts"
import { defaultLlmList } from "../store/config.ts"
import type { Store } from "../store/handle.ts"
import { ensureBinary } from "./binaries.ts"
import { probeLlamaServer } from "./capabilities.ts"
import {
  BackendStartError,
  BusyError,
  errorText,
  failure,
  ModelNotFoundError,
  NotInstalledError,
  NotLoadedError,
  QueueFullError,
  type RuntimeFailure,
  StartupFailedError,
  unavailable,
  UnloadingError
} from "./errors.ts"
import {
  logAdmissionRejected,
  logRolledBack,
  logStartFailed,
  logStopped,
  MEMORY_SETTLE_INTERVAL_MS,
  MEMORY_SETTLE_TIMEOUT_MS,
  settleAfterStop,
  STOP_CRASH,
  STOP_MEMORY,
  STOP_SHUTDOWN,
  STOP_SWITCH,
  STOP_UNLOAD
} from "./events.ts"
import { Life } from "./life.ts"
import { applyObserved, darwinArm64, type LLMPlan, planArgs, planLLM, type PlanInput } from "./plan.ts"
import {
  checkPortFree,
  DEFAULT_STARTUP_BUDGET_MS,
  LARGE_STARTUP_BUDGET_MS,
  LOAD_STOP_GRACE_MS,
  type Process,
  spanned,
  startProcess,
  STOP_GRACE_MS
} from "./process.ts"
import type { IdlePeer, IdleRecovery } from "./recovery.ts"
import { recordBackend } from "./survivors.ts"
import {
  cpuOnlyBackend,
  type Gate,
  goArch,
  projectorFile,
  replaceTemplates,
  runsHere,
  type Target,
  targetTask,
  weights
} from "./target.ts"
import { answer, newQueued, type Queued, removeQueued, waitQueued } from "./waitqueue.ts"

export const LARGE_STARTUP_WEIGHTS = 10 * GIB
/** How often a running model's memory is sampled. */
export const SAMPLE_PERIOD_MS = 5000
/** How often an unload's drain checks for the last lease. */
export const UNLOAD_POLL_MS = 20
/** placement.go: the wait for llama-server's placement lines after /health answers. */
export const PLACEMENT_SETTLE_MS = 2000
export const CPU_PLACEMENT_SETTLE_MS = 250
/** default_llm.go */
export const DEFAULT_DWELL_MS = 30_000
export const UPGRADE_SAMPLES = 3
export const UPGRADE_MARGIN = 1 << 30

type Spawner = ChildProcessSpawner.ChildProcessSpawner

/**
 * What a runtime's tests change: how it reads a backend's memory, how often, and the post-stop
 * settle. Nothing set is how the package runs.
 */
export interface Hooks {
  /** Reads a backend's memory; `sampling` ends when the backend stops. Default: footprint. */
  readonly sample?: ((pid: number, sampling: Life) => Effect.Effect<number | undefined>) | undefined
  readonly samplePeriodMs?: number | undefined
  readonly settleMs?: number | undefined
  readonly settleStepMs?: number | undefined
}

export const hookPeriod = (h: Hooks): number => h.samplePeriodMs ?? SAMPLE_PERIOD_MS
export const hookSettleLimit = (h: Hooks): number => h.settleMs ?? MEMORY_SETTLE_TIMEOUT_MS
export const hookSettleInterval = (h: Hooks): number => h.settleStepMs ?? MEMORY_SETTLE_INTERVAL_MS

/** Where a load's placement inputs come from (HostPlacement at serve time). */
export interface PlacementSource {
  /** The stored choice for a model on this device. */
  request(modelId: string): Effect.Effect<PlacementRequest>
  /** This machine and the target backend now. */
  device(t: Target | undefined): Effect.Effect<Device>
}

/** The store reads the manager and its placement source make; a write-free view of the store. */
export type StoreReads = Pick<Store, "observedPeaks" | "placement">

/** The LLM manager's collaborators (LLMDeps). */
export interface LLMDeps {
  root: string
  modelsDir: string
  runtimesDir: string
  store: Store | undefined
  /**
   * The store reads admission needs, for a manager without a store (a gateway whose database is
   * `query_only`): observed peaks still raise the demand, as they do in Go.
   */
  reads?: StoreReads | undefined
  catalog: Catalog
  memory: Controller
  memoryGB: number
  ctxOverride: number
  /** Replaces the active model's file (serve --llm-model-file). */
  modelFileOverride: string
  portOverride: number
  queueCapacity: number
  queueTimeoutMs: number
  /** Overrides managed resolution (tests: a fake backend). */
  binary: string
  /** Runs before a switch computes admission. */
  beforeSwitch?: Effect.Effect<void> | undefined
  /** Downloads a missing model (serve --install-missing); undefined: NotInstalledError. */
  install?: ((modelId: string) => Effect.Effect<void, RuntimeFailure>) | undefined
  /** Resolves the backend selection (undefined: every model runs on the managed llama-server). */
  gate?: Gate | undefined
  /** Persists modelId as the active model of kind after a switch to it. */
  activate?: ((kind: string, modelId: string) => Effect.Effect<void>) | undefined
  /** Identifies a model's current backend selection; a changed key restarts it on its next request. */
  selectionKey?: ((modelId: string) => Effect.Effect<string>) | undefined
  /** Stops idle runtimes of other modalities when a model is refused for memory. */
  recovery?: IdleRecovery | undefined
  placement?: PlacementSource | undefined
  /** Admits a discrete placement's GPU bytes on gpu:0. */
  gpuPool?: GPUPool | undefined
  hooks: Hooks
}

export const llmDeps = (d: Pick<LLMDeps, "catalog" | "memory"> & Partial<LLMDeps>): LLMDeps => ({
  root: "",
  modelsDir: "",
  runtimesDir: "",
  store: undefined,
  memoryGB: 0,
  ctxOverride: 0,
  modelFileOverride: "",
  portOverride: 0,
  queueCapacity: 16,
  queueTimeoutMs: 60_000,
  binary: "",
  hooks: {},
  ...d
})

interface Backend {
  readonly modelId: string
  key: string
  readonly spec: Spec | undefined
  readonly target: Target | undefined
  readonly demand: Demand
  readonly plan: LLMPlan
  readonly proc: Process
  readonly res: { bytes(): number; release(): void; materialize(pid: number): void }
  readonly baseUrl: string
  /** Closed when the backend is stopped on purpose. */
  readonly stop: Deferred.Deferred<void>
  /** Ends with the backend: a stop does not wait out a memory sample. */
  readonly sampling: Life
  /** The whole end of the backend, once, whoever gets there first; a second caller waits on it. */
  stopped: Deferred.Deferred<void> | undefined
  /** Stopped because memory turned critical. */
  emergency: boolean
}

/** An admitted request. Release it when the response body completes. */
export class Lease {
  private released = false
  /** How long the request waited, excluding its own model's activation. */
  waitedMs = 0

  constructor(
    private readonly m: LLM,
    /** @internal */ readonly b: Backend,
    readonly baseUrl: string,
    readonly modelId: string,
    readonly plan: LLMPlan,
    readonly spec: Spec | undefined,
    /** The queue when the lease was granted. */
    readonly active: number,
    readonly slots: number,
    readonly waiting: number
  ) {}

  release(): void {
    if (this.released) return
    this.released = true
    this.m.active--
    this.m.pump()
  }

  /** Whether the lease's runtime was stopped because memory turned critical (a 503 with Retry-After). */
  interrupted(): boolean {
    return this.b.emergency
  }
}

type Waiter = Queued<Lease, RuntimeFailure>

/** The runtime's lifecycle state for health and metadata. */
export interface Snapshot {
  /** disabled | idle | starting | running | draining | stopping | failed */
  readonly state: string
  /** The running model, else the active one. */
  readonly modelId: string
  readonly slots: number
  readonly active: number
  readonly waiting: number
  readonly capacity: number
  readonly accepting: boolean
}

/** The effective default chat model. */
export interface DefaultChoice {
  readonly modelId: string
  readonly preferred: string
  /** Why the preferred model is not used, in product words ("" when it is). */
  readonly reason: string
}

/** The active model plus the selected ones, in order. */
export const configuredIds = (cfg: Config, kind: string): Array<string> => {
  const ids: Array<string> = []
  for (const id of [cfg.active[kind] ?? "", ...(cfg.selected[kind] ?? [])]) {
    if (id !== "" && !ids.includes(id)) ids.push(id)
  }
  return ids
}

/** A custom backend's declared memory rule: an estimate whose assumption the definition states. */
export const customDemand = (t: Target, plan: LLMPlan): Demand => {
  const mem = t.backend.launch?.memory
  const b = Math.trunc(plan.artifactBytes * (mem?.weightsFactor ?? 0)) + Math.trunc((mem?.overheadGb ?? 0) * GIB)
  return { unifiedBytes: b, hostBytes: b, acceleratorBytes: b, confidence: "declared" }
}

const NOT_INSTALLED = "not installed" as const

const joinHostPort = (host: string, port: number) => (host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`)

interface TargetAnswer {
  readonly target: Target | undefined
  readonly err: RuntimeFailure | undefined
}

export class LLM implements IdlePeer {
  /** @internal */ active = 0
  /** @internal */ readonly queue: Array<Waiter> = []
  private cur: Backend | undefined
  private starting = false
  private cancelSwitch: Life | undefined
  private stopping = false
  private closed = false
  private failed = false
  private claimed = false
  private unloading = ""
  private unloaders = 0
  private readonly geometry = new Map<string, { mtime: number; g: Geometry | undefined }>()
  private readonly switches = new Set<Fiber.Fiber<unknown, unknown>>()
  private readonly watches = new Set<Fiber.Fiber<unknown, unknown>>()
  private readonly probes = new Set<Fiber.Fiber<unknown, unknown>>()
  private readonly chooser = {
    list: [] as Array<string>,
    cur: "",
    reason: "",
    since: 0,
    streak: 0,
    now: undefined as (() => number) | undefined
  }

  private constructor(
    readonly d: LLMDeps,
    private cfg: Config,
    private readonly context: Context.Context<Spawner>
  ) {
    if (d.queueCapacity <= 0) d.queueCapacity = 16
    if (d.queueTimeoutMs <= 0) d.queueTimeoutMs = 60_000
  }

  static make(d: LLMDeps, cfg: Config): Effect.Effect<LLM, never, Spawner> {
    return Effect.map(Effect.context<Spawner>(), (ctx) => new LLM(d, cfg, ctx))
  }

  /** Runs an effect in a fiber of its own, tracked in set until it ends. */
  private fork(set: Set<Fiber.Fiber<unknown, unknown>>, effect: Effect.Effect<unknown, unknown, Spawner>): void {
    const fiber = Effect.runForkWith(this.context)(effect)
    set.add(fiber)
    fiber.addObserver(() => set.delete(fiber))
  }

  /** The configuration snapshot the manager runs with. */
  config(): Config {
    return this.cfg
  }

  /** Replaces the configuration snapshot (after the active model changed). */
  setConfig(cfg: Config): void {
    this.cfg = cfg
  }

  /** Sets the clock the default chooser reads (tests). */
  setClock(now: () => number): void {
    this.chooser.now = now
  }

  private port(): number {
    return this.d.portOverride > 0 ? this.d.portOverride : this.cfg.port
  }

  // ---- resolution and planning -------------------------------------------------------------

  /** Maps a requested model ("" = the default) to a configured id, with its catalog entry. */
  resolve(
    model: string
  ): Effect.Effect<{ readonly modelId: string; readonly spec: Spec | undefined }, RuntimeFailure, Spawner> {
    const self = this
    return Effect.gen(function* () {
      let id = model
      if (id === "") id = (yield* self.defaultModel(true)).modelId
      if (!configuredIds(self.cfg, "llm").includes(id)) {
        // Imported models run without being configured.
        const t = yield* self.target(Life.background(), id, false)
        if (t.target === undefined || !t.target.imported || targetTask(t.target) === "") {
          return yield* new ModelNotFoundError()
        }
      }
      return { modelId: id, spec: self.d.catalog.byId(id) }
    })
  }

  /** GGUF geometry, cached by path and modification time. */
  private geometryFor(path: string): Geometry | undefined {
    let mtime: number
    try {
      mtime = statSync(path).mtimeMs
    } catch {
      return undefined
    }
    const e = this.geometry.get(path)
    if (e !== undefined && e.mtime === mtime) return e.g
    const g = readGeometrySync(path)
    this.geometry.set(path, { mtime, g })
    return g
  }

  /**
   * Resolves the model through the gate; no target without one. A launch passes its own life (a
   * download the gate starts ends with it) and install; a question downloads nothing.
   */
  private target(life: Life, modelId: string, install: boolean): Effect.Effect<TargetAnswer> {
    const gate = this.d.gate
    if (gate === undefined) return Effect.succeed({ target: undefined, err: undefined })
    return life.bound(gate(modelId, install)).pipe(
      Effect.map((a) => ({ target: a.target, err: a.missing })),
      Effect.catch((err: RuntimeFailure) => Effect.succeed({ target: undefined, err }))
    )
  }

  /** The launch plan for a model, without starting anything. */
  plan(modelId: string): Effect.Effect<LLMPlan, RuntimeFailure> {
    return Effect.flatMap(this.target(Life.background(), modelId, false), (t) => this.planFor(modelId, t.target))
  }

  private planFor(modelId: string, t: Target | undefined): Effect.Effect<LLMPlan, RuntimeFailure> {
    const self = this
    return Effect.gen(function* () {
      const cpuOnly = yield* self.cpuOnly(t)
      if (t !== undefined && t.imported) {
        if (t.variant === undefined) {
          const first = t.model?.variants[0]
          if (first === undefined) return yield* failure("the model has no variant")
          t.variant = first // listing a model without a selection
        }
        const w = weights(t)
        if (typeof w !== "string") return yield* w
        let artifactBytes = 0
        for (const a of t.variant.artifacts) {
          if (a.role === "weights") {
            try {
              artifactBytes += statSync(join(t.dir, a.filename)).size
            } catch {
              // missing: counts nothing
            }
          }
        }
        const p = projectorFile(t)
        const input: PlanInput = {
          cpuOnly,
          config: self.cfg,
          modelId,
          modelsDir: t.dir,
          modelFile: w,
          memoryGB: self.d.memoryGB,
          ctxOverride: self.d.ctxOverride,
          port: self.port(),
          task: targetTask(t),
          geometry: self.geometryFor(join(t.dir, w)),
          projector: p === "" ? undefined : join(t.dir, p),
          artifactBytes
        }
        const plan = planLLM(input)
        return plan instanceof Error ? yield* plan : plan
      }
      const spec = self.d.catalog.byId(modelId)
      let file = spec === undefined ? `${modelId}.gguf` : (primary(spec)?.filename ?? `${modelId}.gguf`)
      let override = ""
      if (self.d.modelFileOverride !== "" && modelId === self.cfg.active["llm"]) {
        override = self.d.modelFileOverride
        file = override
      }
      const plan = planLLM({
        cpuOnly,
        config: self.cfg,
        spec,
        modelId,
        modelsDir: self.d.modelsDir,
        memoryGB: self.d.memoryGB,
        ctxOverride: self.d.ctxOverride,
        port: self.port(),
        modelFile: override === "" ? undefined : override,
        geometry: self.geometryFor(join(self.d.modelsDir, file))
      })
      return plan instanceof Error ? yield* plan : plan
    })
  }

  /** Whether this machine and backend cannot take any layers on a GPU. */
  private cpuOnly(t: Target | undefined): Effect.Effect<boolean> {
    const p = this.d.placement
    if (p === undefined) return Effect.succeed(false)
    return Effect.map(p.device(t), (d) => d.platform === CPU_ONLY)
  }

  /** A model's catalog entry, unless it runs as an import. */
  private specFor(modelId: string, t: Target | undefined): Spec | undefined {
    return t?.imported === true ? undefined : this.d.catalog.byId(modelId)
  }

  /** The demand this launch is admitted with. */
  private demandFor(modelId: string, plan: LLMPlan, t: Target | undefined): Effect.Effect<Demand> {
    if (t !== undefined && t.backend.adapter === "process-openai/v1") return Effect.succeed(customDemand(t, plan))
    return this.admissionDemand(this.specFor(modelId, t), plan)
  }

  /**
   * The demand a launch is admitted with, most trusted first: this machine's observed peak, the
   * checked-in measurement, a feed peak for exactly this file and launch shape, the estimate.
   * Evidence applies only when the launch loads the catalog's primary file.
   */
  admissionDemand(spec: Spec | undefined, plan: LLMPlan): Effect.Effect<Demand> {
    const self = this
    return Effect.gen(function* () {
      const p = spec === undefined ? undefined : primary(spec)
      if (spec === undefined || basename(plan.modelPath) !== (p?.filename ?? "")) return plan.demand
      const shape = launchShape(plan.launch)
      const sha = p?.sha256 ?? ""
      const reads = self.d.store ?? self.d.reads
      if (sha !== "" && reads !== undefined) {
        const peaks = yield* Effect.result(reads.observedPeaks(spec.modelId, sha))
        if (Result.isSuccess(peaks)) {
          const d = applyObserved(plan.demand, peaks.success, shape)
          if (d.confidence === "observed") return d
        }
      }
      if (plan.demand.confidence === "measured") return plan.demand
      let best: MemoryPeak | undefined
      for (const fp of self.d.catalog.plannableFeedPeaks(spec)) {
        if (fp.launchShape === shape && (best === undefined || fp.peakBytes > best.peakBytes)) best = fp
      }
      if (best === undefined) return plan.demand
      const catalogBytes = totalArtifactBytes(spec)
      const feed = feedDemand(spec, best, catalogBytes, plan.launch.promptCacheBytes)
      // The feed measured the catalog file; a larger local file adds its extra.
      const extra = Math.max(plan.artifactBytes, catalogBytes) - catalogBytes
      return {
        ...feed,
        unifiedBytes: feed.unifiedBytes + extra,
        hostBytes: feed.hostBytes + extra,
        acceleratorBytes: feed.acceleratorBytes + extra
      }
    })
  }

  // ---- state -------------------------------------------------------------------------------

  /** The resident model and its plan, if any, and the requests in flight. */
  running(): { readonly modelId: string; readonly plan: LLMPlan | undefined; readonly active: number } {
    return this.cur === undefined
      ? { modelId: "", plan: undefined, active: this.active }
      : { modelId: this.cur.modelId, plan: this.cur.plan, active: this.active }
  }

  /** The running backend's pid, 0 without one (tests and diagnostics). */
  runningPid(): number {
    return this.cur?.proc.pid ?? 0
  }

  /** The models this manager holds: the running one and any being started. */
  loadedOrLoading(): Array<string> {
    const ids: Array<string> = []
    if (this.cur !== undefined) ids.push(this.cur.modelId)
    if (this.starting) for (const w of this.queue) if (w.dispatching) ids.push(w.model)
    return ids
  }

  snapshot(): Snapshot {
    let state: string
    let modelId = this.cfg.active["llm"] ?? ""
    let slots = 0
    if (this.closed) state = "stopping"
    else if (this.starting) state = "starting"
    else if (this.cur !== undefined) {
      state = "running"
      modelId = this.cur.modelId
      slots = this.cur.plan.parallel.slots
      if (this.queue.length > 0 && this.queue[0]!.model !== this.cur.modelId && this.active > 0) state = "draining"
    } else if (this.failed) state = "failed"
    else state = "idle"
    if (configuredIds(this.cfg, "llm").length === 0) state = "disabled"
    return {
      state,
      modelId,
      slots,
      active: this.active,
      waiting: this.queue.length,
      capacity: this.d.queueCapacity,
      accepting: !this.closed
    }
  }

  /** Requests running now and waiting. */
  activity(): { readonly inFlight: number; readonly queued: number } {
    return { inFlight: this.active, queued: this.queue.length }
  }

  /** The LLM is serving, starting or has work queued. */
  busy(): boolean {
    return this.active > 0 || this.starting || this.queue.length > 0
  }

  /** Whether modelId is being started now (a placement change is refused then). */
  loading(modelId: string): boolean {
    return this.starting && this.queue.length > 0 && this.queue[0]!.model === modelId
  }

  /** The running backend's memory footprint (macOS). */
  footprint(): Effect.Effect<number | undefined, never, Spawner> {
    const b = this.cur
    if (b === undefined) return Effect.succeed(undefined)
    return footprint(b.proc.pid).pipe(Effect.timeoutOrElse({ duration: 3000, orElse: () => Effect.succeed(undefined) }))
  }

  // ---- the queue ---------------------------------------------------------------------------

  private selectionKey(modelId: string): Effect.Effect<string> {
    return this.d.selectionKey?.(modelId) ?? Effect.succeed("")
  }

  /**
   * Waits in the FIFO queue until the model is running and a slot is free. The queue deadline covers
   * waiting and model transitions, not the backend start this request itself triggers.
   */
  acquire(modelId: string): Effect.Effect<Lease, RuntimeFailure> {
    const self = this
    return Effect.gen(function* () {
      const start = Date.now()
      const key = yield* self.selectionKey(modelId)
      if (self.closed) return yield* unavailable()
      if (self.unloading === modelId) return yield* new UnloadingError()
      if (self.queue.length >= self.d.queueCapacity) return yield* new QueueFullError()
      const w = newQueued<Lease, RuntimeFailure>(modelId, key)
      self.queue.push(w)
      self.pump()
      const lease = yield* waitQueued(
        self.queue,
        w,
        self.d.queueTimeoutMs,
        () => self.pump(),
        (l) => Effect.sync(() => l.release())
      )
      lease.waitedMs = w.dispatched - start
      return lease
    })
  }

  private grant(w: Waiter): void {
    const b = this.cur!
    this.queue.shift()
    this.active++
    if (w.dispatched === 0) w.dispatched = Date.now()
    w.lease = new Lease(
      this,
      b,
      b.baseUrl,
      b.modelId,
      b.plan,
      b.spec,
      this.active,
      b.plan.parallel.slots,
      this.queue.length
    )
    answer(w, undefined)
  }

  private fail(w: Waiter, err: RuntimeFailure): void {
    removeQueued(this.queue, w)
    answer(w, err)
  }

  /** Dispatches from the head of the queue. Later requests never bypass a switch the head waits for. */
  pump(): void {
    while (this.queue.length > 0 && !this.starting && !this.claimed && !this.closed && this.unloading === "") {
      const head = this.queue[0]!
      if (this.cur !== undefined && this.cur.modelId === head.model && this.cur.key === head.key) {
        if (this.active >= this.cur.plan.parallel.slots) return
        this.grant(head)
        continue
      }
      if (this.stopping) {
        this.fail(head, unavailable())
        continue
      }
      if (this.active > 0) return // drain the current model first
      this.starting = true
      head.dispatching = true
      head.dispatched = Date.now()
      const life = new Life()
      this.cancelSwitch = life
      const { model, key } = head
      this.fork(this.switches, this.switchTo(life, model, key))
      return
    }
  }

  // ---- switching ---------------------------------------------------------------------------

  /**
   * Replaces the running model. Preflight checks admission as if the current model were stopped,
   * crediting it at most its measured footprint, so a switch that cannot fit never stops the current
   * model. If the new model fails after the old one stopped, the old one is restored.
   */
  private switchTo(life: Life, modelId: string, key: string): Effect.Effect<void, never, Spawner> {
    const self = this
    return Effect.gen(function* () {
      const attempt = self.doSwitch(life, modelId, key)
      const err =
        self.d.recovery === undefined
          ? (yield* attempt)[1]
          : yield* self.d.recovery.retryAfterRecovery(life, "llm", attempt)
      self.starting = false
      self.cancelSwitch = undefined
      self.failed = err !== undefined && self.cur === undefined && !life.done // an eviction is not a failed start
      if (err !== undefined) {
        while (self.queue.length > 0 && self.queue[0]!.model === modelId && self.queue[0]!.key === key) {
          self.fail(self.queue[0]!, err)
        }
      }
      self.pump()
    })
  }

  private doSwitch(
    life: Life,
    modelId: string,
    key: string
  ): Effect.Effect<readonly [Demand, RuntimeFailure | undefined], never, Spawner> {
    const self = this
    let demand: Demand = { unifiedBytes: 0, hostBytes: 0, acceleratorBytes: 0, confidence: "" }
    const run = Effect.gen(function* () {
      if (self.d.beforeSwitch !== undefined) yield* self.d.beforeSwitch
      // Catalog models keep the install check (and its consent error) first; then the selection: an
      // unselected or unavailable backend fails before the current model is stopped.
      const cataloged = self.d.catalog.byId(modelId) !== undefined
      if (cataloged) yield* self.ensureInstalled(life, modelId)
      const ta = yield* self.target(life, modelId, true)
      if (ta.err !== undefined) return yield* Effect.fail(ta.err)
      const t = ta.target
      if (t === undefined && !cataloged) yield* self.ensureInstalled(life, modelId)
      const plan = yield* self.planFor(modelId, t)
      const spec = t?.imported === true ? undefined : self.d.catalog.byId(modelId)
      // The placement is resolved once per load and kept with it: it does not follow free VRAM.
      yield* self.place(modelId, plan, t)
      demand = yield* self.demandFor(modelId, plan, t)
      const prev = self.cur
      if (prev !== undefined) {
        const pre = yield* Effect.result(self.d.memory.checkAdmission(demand, ["llm"]))
        if (Result.isFailure(pre)) {
          yield* logAdmissionRejected(
            "llm",
            pre.failure,
            prev.modelId !== modelId
              ? [
                  ["stage", "switch-preflight"],
                  ["from_model", prev.modelId],
                  ["to_model", modelId]
                ]
              : []
          )
          return yield* Effect.fail(pre.failure)
        }
        yield* self.stopBackend(prev, STOP_SWITCH)
        // Memory must settle before the new model starts; if it never does, the previous model is
        // restored (TS rollBackRejectedSwitch).
        if (prev.modelId !== modelId && !life.done) {
          const settled = yield* Effect.result(
            life.bound(
              settleAfterStop(self.d.memory, demand, hookSettleLimit(self.d.hooks), hookSettleInterval(self.d.hooks))
            )
          )
          if (Result.isFailure(settled)) {
            if (life.done) return yield* Effect.fail(life.cause!) // ended on purpose: nothing is restored
            if (settled.failure instanceof AdmissionError) {
              yield* logRolledBack("llm", prev.modelId, modelId, true, settled.failure)
            }
            yield* self.restore(life, prev)
            return yield* Effect.fail(settled.failure)
          }
        }
      }
      if (life.done) return yield* Effect.fail(life.cause!)
      const started = yield* Effect.result(self.startBackend(life, modelId, spec, plan, demand, t))
      if (Result.isFailure(started)) {
        if (life.done) return yield* Effect.fail(life.cause!) // ended on purpose: nothing comes back
        // A changed backend for the same model is not rolled back: the person chose it, and the old
        // one must not answer in its place.
        if (prev !== undefined && prev.modelId !== modelId) {
          yield* Effect.logWarning("Switch failed; restoring the previous model.").pipe(
            Effect.annotateLogs({
              event: "runtime.switch-rollback",
              runtime: "llm",
              model_id: modelId,
              previous_model_id: prev.modelId,
              error: errorText(started.failure)
            })
          )
          yield* self.restore(life, prev)
        }
        return yield* Effect.fail(started.failure)
      }
      const b = started.success
      b.key = key
      yield* self.install(life, b)
      // Only a chat model becomes the active LLM: a decision or embedding request must not make the
      // next default a model that rejects chat.
      if (self.d.activate !== undefined && t?.imported !== true && self.isChat(modelId)) {
        yield* self.d.activate("llm", modelId)
      }
    })
    return Effect.result(run).pipe(Effect.map((r) => [demand, Result.isFailure(r) ? r.failure : undefined] as const))
  }

  /** Makes a started backend current, unless its switch was ended meanwhile. */
  private install(life: Life, b: Backend): Effect.Effect<void, RuntimeFailure, Spawner> {
    const self = this
    return Effect.gen(function* () {
      if (self.closed) {
        yield* self.stopBackend(b, STOP_SHUTDOWN)
        return yield* unavailable()
      }
      if (life.done) {
        b.emergency = true
        yield* self.stopBackend(b, STOP_MEMORY)
        return yield* Effect.fail(life.cause!)
      }
      self.cur = b
      self.fork(self.watches, self.watch(b))
      const store = self.d.store
      const spec = b.spec
      if (
        spec !== undefined &&
        store !== undefined &&
        (b.target === undefined || b.target.backend.adapter === "llama-server/v1")
      ) {
        self.fork(
          self.probes,
          probeLlamaServer(store, b.baseUrl, spec).pipe(
            Effect.matchEffect({
              onFailure: (e) =>
                Effect.logDebug("Runtime capability probe failed.").pipe(
                  Effect.annotateLogs({ runtime: "llm", model_id: b.modelId, error: errorText(e) })
                ),
              onSuccess: (rec) =>
                rec === undefined
                  ? Effect.void
                  : Effect.logInfo(`Recorded runtime capabilities for ${b.modelId} (${rec.buildInfo}).`).pipe(
                      Effect.annotateLogs({
                        event: "runtime.capabilities-recorded",
                        category: "runtime",
                        runtime: "llm",
                        model_id: b.modelId
                      })
                    )
            })
          )
        )
      }
    })
  }

  /** Checks the model's files (sizes, no hashing) before the current model is touched, installing them when allowed. */
  private ensureInstalled(life: Life, modelId: string): Effect.Effect<void, RuntimeFailure> {
    const self = this
    return Effect.gen(function* () {
      const spec = self.d.catalog.byId(modelId)
      const installed =
        spec !== undefined
          ? (yield* installation(spec, self.d.modelsDir)).complete
          : existsSync(join(self.d.modelsDir, `${modelId}.bin`)) ||
            existsSync(join(self.d.modelsDir, `${modelId}.gguf`))
      if (installed) return
      if (self.d.install === undefined) return yield* new NotInstalledError({ modelId })
      yield* life.bound(self.d.install(modelId))
    })
  }

  /** Starts the previous model again after a switch failed. */
  private restore(life: Life, prev: Backend): Effect.Effect<void, never, Spawner> {
    const self = this
    return Effect.gen(function* () {
      if (life.done) return // the switch was ended; a backend started now would be stopped at once
      const rb = yield* Effect.result(
        self.startBackend(life, prev.modelId, prev.spec, prev.plan, prev.demand, prev.target)
      )
      if (Result.isSuccess(rb)) {
        rb.success.key = prev.key
        yield* Effect.ignore(self.install(life, rb.success)) // its only refusal is an ended switch
      }
    })
  }

  // ---- the backend -------------------------------------------------------------------------

  /**
   * The process name, executable, argv and health path for the selected backend. Every adapter keeps
   * the same admission, health and process supervision; only the command differs.
   */
  private launchCommand(
    life: Life,
    plan: LLMPlan,
    t: Target | undefined
  ): Effect.Effect<readonly [string, string, ReadonlyArray<string>, string], RuntimeFailure, Spawner> {
    const self = this
    return Effect.gen(function* () {
      const arm = darwinArm64()
      if (t === undefined) {
        let bin = self.d.binary
        if (bin === "")
          bin = yield* life.bound(ensureBinary(self.d.runtimesDir, "llama-server")).pipe(Effect.mapError(asFailure))
        return ["llama-server", bin, planArgs(plan, arm), "/health"] as const
      }
      const d = t.backend
      if (!runsHere(d)) return yield* failure(`${d.name} has no build for ${process.platform}/${goArch()}`)
      if (d.adapter === "llama-server/v1") {
        const args = planArgs(plan, arm)
        const cpu = cpuOnlyBackend(d)
        if (cpu && (plan.placement === undefined || !plan.placement.args.includes("-ngl"))) {
          args.push("-ngl", "0") // the chosen CPU build: no layers offloaded
        }
        let bin: string
        if (d.launch !== undefined && d.launch.command !== "")
          bin = d.launch.command // a custom build
        else if (self.d.binary !== "") bin = self.d.binary
        else if (d.runtime !== undefined) {
          const exe = d.runtime.executable
          bin = yield* life
            .bound(ensureBinary(self.d.runtimesDir, exe))
            .pipe(Effect.mapError((e) => failure(`${d.name} is not installed on this device: ${errorText(e)}`)))
        } else return yield* failure(`${d.name} has no executable`)
        if (
          d.runtime !== undefined &&
          !d.runtime.managed &&
          (d.launch === undefined || d.launch.command === "") &&
          self.d.binary === "" &&
          !cpu
        ) {
          return yield* failure(
            `${d.name} has no managed package for this platform; register a build of it as a custom backend`
          )
        }
        return ["llama-server", bin, args, "/health"] as const
      }
      if (d.adapter === "process-openai/v1" && d.launch !== undefined) {
        const l = d.launch
        const values = {
          "{model}": plan.modelPath,
          "{model_dir}": dirname(plan.modelPath),
          "{projector}": plan.projectorPath,
          "{host}": plan.host,
          "{port}": String(plan.port),
          "{ctx}": String(plan.ctxSize)
        }
        const args = l.args.map((a) => replaceTemplates(a, values))
        return [d.id, l.command, args, l.healthPath === "" ? "/v1/models" : l.healthPath] as const
      }
      return yield* failure(`${d.name} (adapter ${d.adapter}) does not run ${targetTask(t)} models`)
    })
  }

  private startBackend(
    life: Life,
    modelId: string,
    spec: Spec | undefined,
    plan: LLMPlan,
    demand: Demand,
    t: Target | undefined
  ): Effect.Effect<Backend, RuntimeFailure, Spawner> {
    const self = this
    const fail = (err: unknown) =>
      Effect.gen(function* () {
        const detail = errorText(err)
        yield* logStartFailed("llm", detail)
        return yield* Effect.fail<RuntimeFailure>(
          t !== undefined && (t.manual || t.imported)
            ? new BackendStartError({ backendId: t.backend.id, detail })
            : new StartupFailedError({ detail })
        )
      })
    return Effect.gen(function* () {
      if (!existsSync(plan.modelPath)) return yield* fail(`model file ${basename(plan.modelPath)} is not installed`)
      const cmd = yield* Effect.result(self.launchCommand(life, plan, t))
      if (Result.isFailure(cmd)) return yield* fail(cmd.failure)
      const [name, bin, args, health] = cmd.success
      const free = yield* Effect.result(checkPortFree(plan.host, plan.port))
      if (Result.isFailure(free)) return yield* fail(free.failure)
      const reserved = yield* Effect.result(self.d.memory.reserve("llm", demand))
      if (Result.isFailure(reserved)) {
        if (life.done) return yield* Effect.fail(life.cause!) // ended on purpose, not refused for memory
        const e = reserved.failure
        if (e instanceof ReservationExistsError) return yield* failure(e.message)
        yield* logAdmissionRejected("llm", e, [], name)
        return yield* Effect.fail(e)
      }
      const res = reserved.success
      // A discrete placement also reserves its GPU bytes on gpu:0.
      let gpuRes: GPUReservation | undefined
      const p = plan.placement
      if (p !== undefined && p.platform === DISCRETE && p.gpuLayers > 0 && self.d.gpuPool !== undefined) {
        const admitted = yield* Effect.result(self.d.gpuPool.admit("llm", p.gpuBytes))
        if (Result.isFailure(admitted)) {
          res.release()
          yield* logAdmissionRejected(
            "llm",
            admitted.failure,
            [
              ["model_id", modelId],
              ["placement_mode", p.mode]
            ],
            name
          )
          return yield* Effect.fail(admitted.failure)
        }
        gpuRes = admitted.success
      }
      return yield* Effect.gen(function* () {
        yield* Effect.logInfo(`Starting ${name} for ${modelId}.`).pipe(
          Effect.annotateLogs({
            event: "runtime.starting",
            runtime: "llm",
            model_id: modelId,
            ctx_size: plan.ctxSize,
            slots: plan.parallel.slots,
            demand_bytes: demand.unifiedBytes,
            demand_confidence: demand.confidence
          })
        )
        const started = yield* Effect.result(spanned("localbase.backend.start", name, startProcess(name, bin, args)))
        if (Result.isFailure(started)) {
          res.release()
          return yield* fail(started.failure)
        }
        const proc = started.success
        yield* recordBackend(self.d.root, "llm", plan.port, proc.pid, Deferred.await(proc.done))
        proc.foreignListenerOK = t?.backend.launch !== undefined
        const budget = plan.artifactBytes >= LARGE_STARTUP_WEIGHTS ? LARGE_STARTUP_BUDGET_MS : DEFAULT_STARTUP_BUDGET_MS
        const base = `http://${joinHostPort(plan.host, plan.port)}`
        const healthy = yield* Effect.result(
          spanned("localbase.backend.model_load", name, life.bound(proc.waitHealthy(base + health, budget)))
        )
        if (Result.isFailure(healthy)) {
          yield* proc.stop(LOAD_STOP_GRACE_MS)
          res.release()
          return yield* fail(healthy.failure)
        }
        const placed = yield* self.checkPlacement(proc, plan)
        if (placed !== undefined) {
          yield* proc.stop(STOP_GRACE_MS)
          res.release()
          yield* logStartFailed("llm", placed.message)
          return yield* Effect.fail(placed)
        }
        res.materialize(proc.pid)
        yield* Effect.logInfo(`${name} is ready for ${modelId}.`).pipe(
          Effect.annotateLogs({ event: "runtime.ready", runtime: "llm", model_id: modelId, pid: proc.pid })
        )
        const backend: Backend = {
          modelId,
          key: "",
          spec,
          target: t,
          demand,
          plan,
          proc,
          res,
          baseUrl: base,
          stop: Deferred.makeUnsafe<void>(),
          sampling: new Life(),
          stopped: undefined,
          emergency: false
        }
        return backend
      }).pipe(Effect.ensuring(Effect.sync(() => gpuRes?.release()))) // resident (or failed) by now
    })
  }

  /** Stops b, once, whoever comes first; a caller that comes second waits until the memory is released. */
  private stopBackend(b: Backend, reason: string): Effect.Effect<void> {
    const self = this
    return Effect.suspend(() => {
      if (self.cur === b) self.cur = undefined
      if (b.stopped !== undefined) return Deferred.await(b.stopped)
      const stopped = Deferred.makeUnsafe<void>()
      b.stopped = stopped
      b.sampling.cancel(unavailable())
      Deferred.doneUnsafe(b.stop, Exit.void)
      return Effect.gen(function* () {
        yield* b.proc.stop(STOP_GRACE_MS)
        yield* logStopped("llm", b.modelId, reason, b.res.bytes(), b.proc.pid)
        b.res.release()
      }).pipe(Effect.ensuring(Deferred.succeed(stopped, undefined)), Effect.uninterruptible)
    })
  }

  /** Samples the observed peak and handles an unexpected exit: the slot clears, the next request starts it again. */
  private watch(b: Backend): Effect.Effect<void, never, Spawner> {
    const self = this
    const hooks = this.d.hooks
    const sha = b.spec === undefined ? "" : (primary(b.spec)?.sha256 ?? "")
    const record = sha !== "" && process.platform === "darwin" && this.d.store !== undefined
    let peak = 0
    const sample = Effect.gen(function* () {
      if (!record) return
      const read =
        hooks.sample !== undefined
          ? hooks.sample(b.proc.pid, b.sampling)
          : b.sampling.bound(footprint(b.proc.pid)).pipe(Effect.orElseSucceed(() => undefined))
      const bytes = yield* read.pipe(Effect.timeoutOrElse({ duration: 4000, orElse: () => Effect.succeed(undefined) }))
      // Stopped meanwhile: leave the store alone. A write already begun finishes.
      if (bytes !== undefined && bytes > peak && !b.sampling.done) {
        const store = self.d.store!
        const written = yield* Effect.result(
          store.recordObservedPeak({
            modelId: b.modelId,
            artifactSha256: sha,
            launchShape: launchShape(b.plan.launch),
            peakBytes: bytes,
            method: "footprint"
          })
        )
        // Only a recorded peak counts: a failed write comes round again at the next sample.
        if (Result.isFailure(written)) yield* store.writeFailed("observed-peak", written.failure)
        else peak = bytes
      }
    })
    return Effect.gen(function* () {
      yield* sample
      while (true) {
        const next = yield* Effect.raceAll([
          Deferred.await(b.stop).pipe(Effect.as("stop" as const)),
          Deferred.await(b.proc.done).pipe(Effect.as("exit" as const)),
          Effect.sleep(hookPeriod(hooks)).pipe(Effect.as("tick" as const))
        ])
        if (next === "stop") return
        if (next === "exit") {
          const crashed = self.cur === b
          if (crashed) self.cur = undefined
          if (crashed) {
            yield* Effect.logError("llama-server exited unexpectedly.").pipe(
              Effect.annotateLogs({
                event: "runtime.exited",
                runtime: "llm",
                model_id: b.modelId,
                error: b.proc.exitErr()
              })
            )
            if (b.stopped === undefined) {
              const stopped = Deferred.makeUnsafe<void>()
              b.stopped = stopped
              b.sampling.cancel(unavailable())
              yield* logStopped("llm", b.modelId, STOP_CRASH, b.res.bytes(), b.proc.pid)
              b.res.release()
              yield* Deferred.succeed(stopped, undefined)
            }
            self.pump()
          }
          return
        }
        yield* sample
      }
    }).pipe(Effect.ensuring(Effect.sync(() => b.sampling.cancel(unavailable()))))
  }

  // ---- stopping ----------------------------------------------------------------------------

  /** Stops the runtime and rejects queued work (memory critical). */
  emergencyStop(reason: RuntimeFailure): Effect.Effect<void> {
    const self = this
    return Effect.gen(function* () {
      const b = self.cur
      if (b !== undefined) b.emergency = true
      while (self.queue.length > 0) self.fail(self.queue[0]!, reason)
      self.cancelSwitch?.cancel(reason)
      if (b !== undefined) yield* self.stopBackend(b, STOP_MEMORY)
      yield* awaitAll(self.probes)
    })
  }

  /**
   * Ends a load in flight and starts no other. The gateway calls it first when it stops: a model
   * already loaded goes on serving what it holds until close.
   */
  stopLoads(): void {
    this.stopping = true
    this.cancelSwitch?.cancel(unavailable())
    this.pump()
  }

  /** Rejects queued work and stops the runtime, after a switch in flight has finished. */
  close(): Effect.Effect<void> {
    const self = this
    return Effect.gen(function* () {
      self.closed = true
      while (self.queue.length > 0) self.fail(self.queue[0]!, unavailable())
      self.cancelSwitch?.cancel(unavailable())
      // A switch in flight finishes (and sees closed) before the backend stops, and probes finish
      // before the store they write to is closed.
      yield* awaitAll(self.switches)
      const b = self.cur
      if (b !== undefined) yield* self.stopBackend(b, STOP_SHUTDOWN)
      yield* awaitAll(self.watches)
      yield* awaitAll(self.probes)
    })
  }

  // ---- unload ------------------------------------------------------------------------------

  /**
   * Drains modelId and stops it, waiting up to waitMs for in-flight requests (0: refuse at once if
   * any). Queued requests for the model that have not started are refused with UnloadingError, as
   * are new ones until the drain ends. Returns the reserved bytes it freed.
   */
  unload(modelId: string, waitMs: number): Effect.Effect<number, RuntimeFailure> {
    const self = this
    return Effect.gen(function* () {
      const b = self.cur
      if (b === undefined || b.modelId !== modelId) return yield* new NotLoadedError()
      if (self.starting || (self.unloading !== "" && self.unloading !== modelId)) {
        return yield* new BusyError({ modelId, inFlight: self.active })
      }
      if (waitMs <= 0 && self.active > 0) return yield* new BusyError({ modelId, inFlight: self.active })
      self.unloading = modelId
      self.unloaders++
      for (const w of [...self.queue]) if (w.model === modelId && !w.dispatching) self.fail(w, new UnloadingError())
      const deadline = Date.now() + waitMs
      while (true) {
        if (self.cur !== b) {
          // Stopped meanwhile (memory, a crash): nothing left to unload.
          self.endUnload()
          return 0
        }
        if (self.active === 0 && !self.starting && !self.claimed) {
          self.claimed = true
          const freed = b.res.bytes()
          yield* self.stopBackend(b, STOP_UNLOAD)
          self.claimed = false
          self.endUnload()
          return freed
        }
        if (Date.now() > deadline) {
          const n = self.active
          self.endUnload()
          return yield* new BusyError({ modelId, inFlight: n })
        }
        yield* Effect.sleep(UNLOAD_POLL_MS)
      }
    }).pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          if (self.unloaders > 0) self.endUnload()
        })
      )
    )
  }

  /** One unload of the model finishing; its protection ends with the last of them. */
  private endUnload(): void {
    if (--this.unloaders === 0) this.unloading = ""
    this.pump()
  }

  // ---- idle recovery -----------------------------------------------------------------------

  runtimeId(): string {
    return "llm"
  }

  idle(): boolean {
    return (
      this.cur !== undefined &&
      this.active === 0 &&
      !this.starting &&
      !this.claimed &&
      !this.closed &&
      this.queue.length === 0
    )
  }

  claimIdle(): boolean {
    if (!this.idle()) return false
    this.claimed = true
    return true
  }

  stopClaimed(): Effect.Effect<void> {
    const b = this.cur
    return b === undefined ? Effect.void : this.stopBackend(b, STOP_MEMORY)
  }

  unclaim(): void {
    if (this.claimed) {
      this.claimed = false
      this.pump()
    }
  }

  // ---- placement ---------------------------------------------------------------------------

  /** Resolves the CPU/GPU placement for this load, kept with the plan until the model loads again. */
  private place(modelId: string, plan: LLMPlan, t: Target | undefined): Effect.Effect<void, PlacementError> {
    const p = this.d.placement
    if (p === undefined) return Effect.void
    return Effect.flatMap(p.request(modelId), (req) => this.placeWith(modelId, plan, t, req))
  }

  private placeWith(
    modelId: string,
    plan: LLMPlan,
    t: Target | undefined,
    req: PlacementRequest
  ): Effect.Effect<void, PlacementError> {
    const self = this
    const source = this.d.placement
    return Effect.gen(function* () {
      if (source === undefined || plan.embedding) return
      const layers = plan.geometry?.blockCount ?? 0
      if (layers === 0) return // no geometry: today's launch, nothing planned
      const loaded = yield* Effect.result(loadModel(plan.modelPath, layers))
      if (Result.isFailure(loaded)) return // an unreadable tensor table keeps today's launch
      const dev = yield* source.device(t)
      const spec = self.specFor(modelId, t)
      const model = {
        ...loaded.success,
        hostExtraBytes: hostExtraBytes(
          resolveShape(spec?.size ?? "", spec?.quant ?? "", plan.artifactBytes, plan.geometry),
          plan.launch
        )
      }
      const kv = kvCacheBytes(
        plan.geometry!,
        plan.launch.ctxTokens,
        Math.max(1, plan.launch.slots),
        plan.launch.cacheTypeK,
        plan.launch.cacheTypeV
      )
      const p = resolvePlacement(model, kv, dev, req)
      if (p instanceof PlacementError) {
        yield* Effect.logWarning(`The placement for ${modelId} cannot be used: ${p.message}`).pipe(
          Effect.annotateLogs({
            event: "runtime.placement-refused",
            runtime: "llm",
            model_id: modelId,
            mode: req.mode,
            code: p.code
          })
        )
        return yield* p
      }
      // One figure: a CPU load reports what admission will ask for, the same evidence and all.
      if (p.gpuLayers === 0) {
        p.hostBytes = self.d.memory.projected(yield* self.demandFor(modelId, plan, t))
        p.note = describePlacement(p, req.mode)
      }
      plan.placement = p
      plan.placedAt = Date.now()
      plan.placementRequest = req
      plan.logPlacement = !(dev.noLogVerbosity ?? false) && !(p.platform === UNIFIED && p.args.length === 0)
      yield* Effect.logInfo(`Placement for ${modelId}: ${p.note}`).pipe(
        Effect.annotateLogs({
          event: "runtime.placement",
          runtime: "llm",
          model_id: modelId,
          mode: p.mode,
          platform: p.platform,
          gpu_layers: p.gpuLayers,
          total_layers: p.totalLayers,
          cpu_moe_layers: p.cpuMoeLayers,
          host_bytes: p.hostBytes,
          gpu_bytes: p.gpuBytes,
          free_vram_bytes: p.freeVramBytes
        })
      )
    })
  }

  /** Validates the backend's startup output against the plan; fails closed on a difference. */
  private checkPlacement(proc: Process, plan: LLMPlan): Effect.Effect<PlacementError | undefined> {
    const p = plan.placement
    if (p === undefined || (p.platform === UNIFIED && p.args.length === 0)) return Effect.succeed(undefined)
    return Effect.gen(function* () {
      // A plan with no GPU layers: the line may never come, so do not wait it out.
      const settle = p.gpuLayers === 0 ? CPU_PLACEMENT_SETTLE_MS : PLACEMENT_SETTLE_MS
      const deadline = Date.now() + settle
      const marker = new TextEncoder().encode("layers to GPU")
      let log = proc.startupLog()
      while (!contains(log, marker) && Date.now() < deadline) {
        yield* Effect.sleep(25)
        log = proc.startupLog()
      }
      return checkPlacementLog(log, p)
    })
  }

  /** The placement the running model was loaded with. */
  loadedPlacement(modelId: string): LLMPlan | undefined {
    return this.cur !== undefined && this.cur.modelId === modelId ? this.cur.plan : undefined
  }

  /** Resolves req for modelId now, without loading anything: what the next load would do. */
  previewPlacement(modelId: string, req: PlacementRequest): Effect.Effect<LLMPlan, RuntimeFailure> {
    const self = this
    return Effect.gen(function* () {
      if (self.d.placement === undefined) return yield* failure("placement planning is not available")
      const t = yield* self.target(Life.background(), modelId, false)
      const plan = yield* self.planFor(modelId, t.target)
      yield* self.placeWith(modelId, plan, t.target, req)
      return plan
    })
  }

  /** What the model's next load would count for against this computer's memory; undefined when it cannot be told. */
  nextLoadBytes(modelId: string): Effect.Effect<number | undefined> {
    const self = this
    return Effect.gen(function* () {
      const t = yield* self.target(Life.background(), modelId, false)
      const plan = yield* Effect.result(self.planFor(modelId, t.target))
      if (Result.isFailure(plan)) return undefined
      if (self.d.placement !== undefined) yield* Effect.ignore(self.place(modelId, plan.success, t.target)) // a refusal still leaves a figure
      return self.d.memory.projected(yield* self.demandFor(modelId, plan.success, t.target))
    })
  }

  /** Sets the placement source (before any load). */
  setPlacementSource(p: PlacementSource | undefined): void {
    this.d.placement = p
  }

  // ---- the default chat model --------------------------------------------------------------

  private clock(): number {
    return this.chooser.now?.() ?? Date.now()
  }

  /**
   * The effective default chat model. decision marks a decision point (a new conversation, or a
   * request that names no model); otherwise the last choice is reported, choosing only if none was.
   */
  defaultModel(decision: boolean): Effect.Effect<DefaultChoice> {
    const self = this
    return Effect.gen(function* () {
      const cfg = self.cfg
      const list = defaultLlmList(cfg)
      if (list.length < 2) {
        const id = self.chatDefault(cfg.active["llm"] ?? "", cfg.selected["llm"] ?? [])
        return { modelId: id, preferred: id, reason: "" }
      }
      const c = self.chooser
      if (c.list.length !== list.length || c.list.some((x, i) => x !== list[i])) {
        c.list = [...list]
        c.cur = ""
        c.reason = ""
        c.streak = 0
      }
      const now = self.clock()
      const keep =
        c.cur !== "" && list.includes(c.cur) && (!decision || self.busy() || now - c.since < DEFAULT_DWELL_MS)
      if (keep) return { modelId: c.cur, preferred: list[0]!, reason: c.reason }
      const prev = c.cur
      const [chosen, reason, cause] = yield* self.chooseDefault(list, prev)
      if (chosen !== prev) {
        c.since = now
        yield* Effect.logInfo("Default chat model selected.").pipe(
          Effect.annotateLogs({
            event: "model.default-selected",
            preferred_model_id: list[0]!,
            model_id: chosen,
            previous_model_id: prev,
            reason: cause
          })
        )
      }
      c.cur = chosen
      c.reason = reason
      return { modelId: chosen, preferred: list[0]!, reason }
    })
  }

  /** The choice rule with hysteresis. cause is the admission outcome for the log. */
  private chooseDefault(list: ReadonlyArray<string>, cur: string): Effect.Effect<readonly [string, string, string]> {
    const self = this
    const c = this.chooser
    return Effect.gen(function* () {
      let first = -1
      const why = new Map<string, unknown>()
      for (const [i, id] of list.entries()) {
        const err = yield* self.fitsNow(id, 0)
        if (err !== undefined) {
          why.set(id, err)
          continue
        }
        first = i
        break
      }
      const ci = list.indexOf(cur)
      let chosen: string
      if (first < 0) {
        chosen = list[list.length - 1]! // none fits: the last one, with its admission error
        c.streak = 0
      } else if (ci < 0 || first >= ci) {
        chosen = list[first]! // first choice, or the current one no longer fits
        c.streak = 0
      } else {
        // An earlier default fits again: move up only when it fits by a margin at UPGRADE_SAMPLES
        // decision points in a row.
        chosen = cur
        if ((yield* self.fitsNow(list[first]!, UPGRADE_MARGIN)) === undefined) {
          c.streak++
          if (c.streak >= UPGRADE_SAMPLES) {
            chosen = list[first]!
            c.streak = 0
          }
        } else c.streak = 0
      }
      if (chosen === list[0]) return [chosen, "", "fits"] as const
      const pref = list[0]!
      let err = why.get(pref)
      if (err === undefined) err = yield* self.fitsNow(pref, UPGRADE_MARGIN) // fits, but the upgrade is not settled
      return [chosen, self.describeFallback(chosen, pref, err), errCause(err)] as const
    })
  }

  private modelName(id: string): string {
    const s = this.d.catalog.byId(id)
    return s === undefined ? id : specName(s)
  }

  /** The short, factual reason the UI shows. */
  private describeFallback(chosen: string, preferred: string, err: unknown): string {
    let why = "needs more free memory than is available"
    if (err === undefined) why = "fits again; LocalBase switches back once it has room to spare"
    else if (err === NOT_INSTALLED) why = "is not installed"
    else if (!(err instanceof AdmissionError)) why = `cannot start: ${errorText(err).replace(/\.$/, "")}`
    return `Using ${this.modelName(chosen)}: ${this.modelName(preferred)} ${why}.`
  }

  /** The admission check a switch to id would face now, plus margin, without starting or stopping anything. */
  /**  (tests) */
  fitsNow(id: string, margin: number): Effect.Effect<unknown> {
    const self = this
    return Effect.gen(function* () {
      const running = self.cur !== undefined && self.cur.modelId === id
      if (running && margin === 0) return undefined
      const sd = yield* Effect.result(self.switchDemand(id, running, false))
      if (Result.isFailure(sd)) return sd.failure
      let demand = sd.success
      if (margin > 0) {
        const pad = Math.max(margin, Math.trunc(demand.unifiedBytes / 10))
        demand = {
          ...demand,
          unifiedBytes: demand.unifiedBytes + pad,
          hostBytes: demand.hostBytes + pad,
          acceleratorBytes: demand.acceleratorBytes + pad
        }
      }
      const r = yield* Effect.result(
        self.d.memory.checkAdmission(demand, ["llm", ...(self.d.recovery?.idleIds("llm") ?? [])])
      )
      return Result.isFailure(r) ? r.failure : undefined
    })
  }

  /** The demand a switch to id would be admitted with, as doSwitch computes it, installing nothing. */
  private switchDemand(
    id: string,
    running: boolean,
    assumeInstalled: boolean
  ): Effect.Effect<Demand, RuntimeFailure | typeof NOT_INSTALLED> {
    const self = this
    return Effect.gen(function* () {
      let spec = self.d.catalog.byId(id)
      const ta = yield* self.target(Life.background(), id, false)
      let err = ta.err
      if (err instanceof NotInstalledError) {
        // The selected variant's files aren't here, and a question doesn't fetch them.
        if (!running && !assumeInstalled) return yield* Effect.fail(NOT_INSTALLED)
        err = undefined
      }
      if (err !== undefined) return yield* Effect.fail(err)
      const t = ta.target
      if (spec !== undefined && t?.imported !== true) {
        const { complete } = yield* installation(spec, self.d.modelsDir)
        if (!complete && !running && !assumeInstalled) return yield* Effect.fail(NOT_INSTALLED)
      }
      const plan = yield* self.planFor(id, t)
      if (t?.imported === true) spec = undefined
      let demand = yield* self.admissionDemand(spec, plan)
      if (t !== undefined && t.backend.adapter === "process-openai/v1") demand = customDemand(t, plan)
      return demand
    })
  }

  /**
   * What a request for id would meet now: the demand a switch would use, on the admission a real one
   * would face, crediting this runtime and every idle one recovery could stop. It changes nothing.
   * assumeInstalled answers the memory question alone, for a model not yet on disk.
   */
  previewAdmission(
    id: string,
    assumeInstalled: boolean
  ): Effect.Effect<{ readonly preview: AdmissionPreview; readonly demand: Demand }, RuntimeFailure> {
    const self = this
    return Effect.gen(function* () {
      const running = self.cur !== undefined && self.cur.modelId === id
      const demand = yield* self
        .switchDemand(id, running, assumeInstalled)
        .pipe(Effect.mapError((e) => (e === NOT_INSTALLED ? new NotInstalledError({ modelId: id }) : e)))
      const p = yield* self.d.memory.preview(demand, ["llm", ...(self.d.recovery?.idleIds("llm") ?? [])])
      return { preview: running ? { ...p, err: undefined } : p, demand } // already loaded: nothing to admit
    })
  }

  /** A chat-capable LLM (not decision or embedding). Models outside the catalog (imported) are chat. */
  isChat(id: string): boolean {
    const s = this.d.catalog.byId(id)
    return s === undefined || (s.kind === "llm" && !isDecision(s) && !isEmbedding(s))
  }

  /** The single-entry default: the active LLM when it is a chat model, else the first selected chat model. */
  private chatDefault(active: string, selected: ReadonlyArray<string>): string {
    if (active !== "" && this.isChat(active)) return active
    return selected.find((id) => this.isChat(id)) ?? active
  }
}

const errCause = (err: unknown): string => {
  if (err === undefined) return "settling"
  if (err instanceof AdmissionError) return "insufficient_memory"
  if (err === NOT_INSTALLED) return "not_installed"
  return errorText(err)
}

const asFailure = (e: unknown): RuntimeFailure =>
  typeof e === "object" && e !== null && "_tag" in e ? (e as RuntimeFailure) : failure(errorText(e))

const contains = (hay: Uint8Array, needle: Uint8Array): boolean => {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer
    return true
  }
  return false
}

const awaitAll = (set: Set<Fiber.Fiber<unknown, unknown>>): Effect.Effect<void> =>
  Effect.suspend(() => (set.size === 0 ? Effect.void : Effect.asVoid(Fiber.awaitAll([...set]))))
