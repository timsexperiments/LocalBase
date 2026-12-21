// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A media runtime (internal/runtime/service.go, the Service half of unload.go and recovery.go): the
 * one resident backend of a non-LLM modality (stt, tts, image, video), a FIFO queue in front of it,
 * memory admission before a start, model switches with preflight, settle, rollback and reload, and
 * crash recovery on the next request. Requests run one at a time, as in TS. The backend comes from
 * the device's selection; its adapter turns it into a command line (image.ts, speech.ts, video.ts).
 *
 * As in llm.ts, every state change is synchronous code on the JS thread, so Go's mutex has no
 * counterpart; Go's goroutines (a switch, a watch, a reload) are fibers this service tracks, so
 * close can wait for them.
 */
import { Context, Deferred, Effect, Exit, Fiber, Result } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { join } from "node:path"
import type { Catalog } from "../catalog/catalog.ts"
import { installation } from "../catalog/download.ts"
import { primary, type Spec, totalArtifactBytes } from "../catalog/spec.ts"
import { AdmissionError } from "../memory/admission.ts"
import { estimateCatalog, feedDemand, measuredCatalog, selectFeedPeak } from "../memory/catalogEstimate.ts"
import { type AdmissionPreview, type Controller, ReservationExistsError } from "../memory/controller.ts"
import { type Demand, GIB } from "../memory/estimate.ts"
import { footprint } from "../memory/host.ts"
import { Group } from "../obs/handler.ts"
import type { Config } from "../store/config.ts"
import type { Store } from "../store/handle.ts"
import { ensureBinary } from "./binaries.ts"
import {
  BackendStartError,
  BusyError,
  errorText,
  failure,
  LaunchError,
  ModelNotFoundError,
  NotConfiguredError,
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
  MODALITY_COMPONENTS,
  settleAfterStop,
  STOP_CANCEL,
  STOP_CRASH,
  STOP_MEMORY,
  STOP_SHUTDOWN,
  STOP_SWITCH,
  STOP_UNLOAD
} from "./events.ts"
import { type CommandContext, type ServiceCommand, sdServerCommand } from "./image.ts"
import { Life } from "./life.ts"
import {
  configuredIds,
  hookPeriod,
  type Hooks,
  hookSettleInterval,
  hookSettleLimit,
  type Snapshot,
  UNLOAD_POLL_MS
} from "./llm.ts"
import { backendHost, mediaShape, raiseToObserved } from "./plan.ts"
import { checkPortFree, LOAD_STOP_GRACE_MS, type Process, spanned, startProcess, STOP_GRACE_MS } from "./process.ts"
import type { IdlePeer, IdleRecovery } from "./recovery.ts"
import { crispasrCommand, type SpeechContext, ttsServerCommand } from "./speech.ts"
import { recordBackend } from "./survivors.ts"
import {
  declaredDemand,
  type Gate,
  goArch,
  replaceTemplates,
  runsHere,
  cpuOnlyBackend,
  type Target,
  taskOf,
  weights,
  weightsBytes
} from "./target.ts"
import { defaultVerify, sdVideoCommand, type Verify, type VideoContext } from "./video.ts"
import { answer, newQueued, type Queued, removeQueued, waitQueued } from "./waitqueue.ts"
import { hasTask } from "../models/model.ts"

type Spawner = ChildProcessSpawner.ChildProcessSpawner

/** TS DEFAULT_MAX_WAITING_INFERENCES and DEFAULT_INFERENCE_QUEUE_WAIT_MS. */
export const DEFAULT_QUEUE_CAPACITY = 16
export const DEFAULT_QUEUE_TIMEOUT_MS = 60_000
export const DEFAULT_SERVICE_STARTUP_MS = 60_000

/** A Service's collaborators (ServiceDeps). */
export interface ServiceDeps {
  /** stt | tts | image | video */
  modality: string
  /** The catalog kind of the modality's models. */
  kind: string
  catalog: Catalog
  store: Store | undefined
  memory: Controller
  config: () => Config
  gate?: Gate | undefined
  selectionKey?: ((modelId: string) => Effect.Effect<string>) | undefined
  runtimesDir: string
  /** Catalog models of this modality. */
  modelsDir: string
  /** For custom voices (<root>/voices/<id>.wav) and the backend records. */
  rootDir: string
  /** Adds to the selection key (TTS: the custom voice set and the marking setting). */
  extraKey?: (() => Effect.Effect<string>) | undefined
  /** Per-root cache for backends (CrispASR voices, Metal caches). */
  cacheDir: string
  host: string
  port: number
  /** Checks a catalog artifact before a video launch (undefined: install.verify). */
  verify?: Verify | undefined
  /** Overrides managed executables by name (tests: a fake server). */
  binaries: Readonly<Record<string, string>>
  queueCapacity: number
  queueTimeoutMs: number
  install?: ((modelId: string) => Effect.Effect<void, RuntimeFailure>) | undefined
  startupMs: number
  /** Persists the active model after a switch (TS activateModel). */
  activate?: ((kind: string, modelId: string) => Effect.Effect<void>) | undefined
  /** Stops idle runtimes of other modalities when a model is refused for memory. */
  recovery?: IdleRecovery | undefined
  hooks: Hooks
}

export const serviceDeps = (
  d: Pick<ServiceDeps, "modality" | "catalog" | "memory" | "config"> & Partial<ServiceDeps>
): ServiceDeps => ({
  kind: d.modality,
  store: undefined,
  runtimesDir: "",
  modelsDir: "",
  rootDir: "",
  cacheDir: "",
  host: "127.0.0.1",
  port: 0,
  binaries: {},
  queueCapacity: 0,
  queueTimeoutMs: 0,
  startupMs: 0,
  hooks: {},
  ...d
})

interface SvcBackend {
  readonly modelId: string
  key: string
  readonly target: Target
  readonly proc: Process
  readonly res: { bytes(): number; release(): void; materialize(pid: number): void }
  readonly baseUrl: string
  /** Closed when the backend is stopped on purpose. */
  readonly stop: Deferred.Deferred<void>
  /** Ends with the backend: a stop does not wait out a memory sample. */
  readonly sampling: Life
  /** The whole end of the backend, once; a second caller waits on it. */
  stopped: Deferred.Deferred<void> | undefined
  /** Stopped because memory turned critical. */
  emergency: boolean
}

/** Exclusive use of the resident backend for one request. */
export class ServiceLease {
  private released = false
  /** How long the request waited, excluding its own model's activation. */
  waitedMs = 0

  constructor(
    private readonly s: Service,
    /** @internal */ readonly b: SvcBackend,
    readonly baseUrl: string,
    readonly modelId: string,
    readonly target: Target
  ) {}

  /** Returns the backend for the next request. */
  release(): void {
    if (this.released) return
    this.released = true
    this.s.busy = false
    this.s.pump()
  }

  /** Whether the lease's runtime was stopped because memory turned critical (a 503 with Retry-After). */
  interrupted(): boolean {
    return this.b.emergency
  }

  /** Stops the backend under a video job (TS supervisedStop); the next job starts it again. The lease stays held. */
  kill(): Effect.Effect<void> {
    return this.s.stopBackend(this.b, STOP_CANCEL)
  }
}

type Waiter = Queued<ServiceLease, RuntimeFailure>

/**
 * The TS switch preflight sizes a catalog image or stt model whose files are missing from the
 * catalog, so the fit check (and a 503 insufficient_memory) comes before the install. The TS tts
 * runtime has no switch preflight.
 */
export const preflightsFromCatalog = (modality: string, spec: Spec | undefined, t: Target): boolean =>
  spec !== undefined && !t.imported && (modality === "image" || modality === "stt")

/**
 * A catalog media model's admission demand (TS catalogDemand then admissionDemand): the checked-in
 * measurement, else a feed peak for exactly this file and launch, else the estimate; a local file
 * larger than the catalog's adds its extra bytes.
 */
export const catalogServiceDemand = (cat: Catalog, spec: Spec, localBytes: number): Demand => {
  const catalogBytes = totalArtifactBytes(spec)
  let d: Demand
  const measured = measuredCatalog(spec, undefined)
  if (measured !== undefined) d = { ...measured, confidence: "measured" }
  else {
    const p = selectFeedPeak(spec, cat.plannableFeedPeaks(spec), undefined)
    d = p !== undefined ? feedDemand(spec, p, catalogBytes, 0) : estimateCatalog(spec, undefined)
  }
  const extra = localBytes - catalogBytes
  if (extra > 0 && d.unifiedBytes > 0) {
    d = {
      ...d,
      unifiedBytes: d.unifiedBytes + extra,
      hostBytes: d.hostBytes + extra,
      acceleratorBytes: d.acceleratorBytes + extra
    }
  }
  return d
}

const joinHostPort = (host: string, port: number) => (host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`)

const ZERO: Demand = { unifiedBytes: 0, hostBytes: 0, acceleratorBytes: 0, confidence: "" }

/** memory.AdmissionPreview{}: what a preview answers when memory was not asked. */
const NO_PREVIEW: AdmissionPreview = {
  requestedBytes: 0,
  reserveBytes: 0,
  availableBytes: 0,
  poolId: "",
  err: undefined
}

export class Service implements IdlePeer {
  private cur: SvcBackend | undefined
  /** @internal */ busy = false
  /** @internal */ readonly queue: Array<Waiter> = []
  private closed = false
  private failed = false
  /** A model is being stopped or started. */
  private switching = false
  /** Idle recovery is stopping the backend; requests are held. */
  private claimed = false
  /** The model draining for an explicit unload. */
  private unloading = ""
  private unloaders = 0
  private cancelSwitch: Life | undefined
  /** The gateway is stopping: no model starts. */
  private stopping = false
  /** What close ends: rolled-back models reloading in the background. */
  private life: Life | undefined
  private readonly switches = new Set<Fiber.Fiber<unknown, unknown>>()
  private readonly watches = new Set<Fiber.Fiber<unknown, unknown>>()
  private readonly reloads = new Set<Fiber.Fiber<unknown, unknown>>()

  private constructor(
    readonly d: ServiceDeps,
    private readonly context: Context.Context<Spawner>
  ) {
    if (d.queueCapacity <= 0) d.queueCapacity = DEFAULT_QUEUE_CAPACITY
    if (d.queueTimeoutMs <= 0) d.queueTimeoutMs = DEFAULT_QUEUE_TIMEOUT_MS
    if (d.startupMs <= 0) d.startupMs = DEFAULT_SERVICE_STARTUP_MS
  }

  static make(d: ServiceDeps): Effect.Effect<Service, never, Spawner> {
    return Effect.map(Effect.context<Spawner>(), (ctx) => new Service(d, ctx))
  }

  private fork(set: Set<Fiber.Fiber<unknown, unknown>>, effect: Effect.Effect<unknown, unknown, Spawner>): void {
    const fiber = Effect.runForkWith(this.context)(effect)
    set.add(fiber)
    fiber.addObserver(() => set.delete(fiber))
  }

  /** The runtime configuration the service reads. */
  config(): Config {
    return this.d.config()
  }

  /** Where the service's backend listens. */
  baseUrl(): string {
    return `http://${joinHostPort(backendHost(this.d.host), this.d.port)}`
  }

  private specFor(t: Target): Spec | undefined {
    return t.imported ? undefined : this.d.catalog.byId(t.modelId)
  }

  // ---- resolution --------------------------------------------------------------------------

  /** Maps a requested model ("" = the active one) to a configured or imported id of this modality. */
  resolve(model: string): Effect.Effect<string, RuntimeFailure> {
    const self = this
    return Effect.gen(function* () {
      const cfg = self.d.config()
      const id = model === "" ? (cfg.active[self.d.kind] ?? "") : model
      if (id === "") return yield* new NotConfiguredError()
      if (configuredIds(cfg, self.d.kind).includes(id)) return id
      const gate = self.d.gate
      if (gate !== undefined) {
        const a = yield* Effect.result(gate(id, false))
        const t = Result.isSuccess(a) ? a.success.target : undefined
        if (t !== undefined && t.imported && t.model !== undefined && hasTask(t.model, taskOf(self.d.modality))) {
          return id
        }
      }
      return yield* new ModelNotFoundError()
    })
  }

  // ---- the queue ---------------------------------------------------------------------------

  /** Waits for exclusive use of modelId's backend, starting or switching it first. */
  acquire(modelId: string): Effect.Effect<ServiceLease, RuntimeFailure> {
    const self = this
    return Effect.gen(function* () {
      const start = Date.now()
      let key = self.d.selectionKey === undefined ? "" : yield* self.d.selectionKey(modelId)
      if (self.d.extraKey !== undefined) key += `|${yield* self.d.extraKey()}`
      if (self.closed) return yield* unavailable()
      if (self.unloading === modelId) return yield* new UnloadingError()
      if (self.queue.length >= self.d.queueCapacity) return yield* new QueueFullError()
      const w = newQueued<ServiceLease, RuntimeFailure>(modelId, key)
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

  private fail(w: Waiter, err: RuntimeFailure): void {
    removeQueued(this.queue, w)
    answer(w, err)
  }

  /** Dispatches the head of the queue. */
  pump(): void {
    while (this.queue.length > 0 && !this.busy && !this.claimed && !this.closed && this.unloading === "") {
      const head = this.queue[0]!
      const b = this.cur
      if (b !== undefined && b.modelId === head.model && b.key === head.key) {
        this.queue.shift()
        this.busy = true
        if (head.dispatched === 0) head.dispatched = Date.now()
        head.lease = new ServiceLease(this, b, b.baseUrl, b.modelId, b.target)
        answer(head, undefined)
        return
      }
      if (this.stopping) {
        this.fail(head, unavailable())
        continue
      }
      this.busy = true // the switch holds the backend
      head.dispatching = true
      head.dispatched = Date.now()
      this.switching = true
      const life = new Life()
      this.cancelSwitch = life
      this.fork(this.switches, this.switchTo(life, head.model, head.key))
      return
    }
  }

  // ---- switching ---------------------------------------------------------------------------

  private switchTo(life: Life, modelId: string, key: string): Effect.Effect<void, never, Spawner> {
    const self = this
    return Effect.gen(function* () {
      const attempt = self.doSwitch(life, modelId, key)
      const err =
        self.d.recovery === undefined
          ? (yield* attempt)[1]
          : yield* self.d.recovery.retryAfterRecovery(life, self.d.modality, attempt)
      self.busy = false
      self.switching = false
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

  /** Resolves the model through the gate for a launch; a launch's download ends with its life. */
  private launchTarget(life: Life, modelId: string): Effect.Effect<Target, RuntimeFailure> {
    const gate = this.d.gate
    if (gate === undefined) return Effect.fail(new StartupFailedError({ detail: "no backend selection" }))
    return life
      .bound(gate(modelId, true))
      .pipe(
        Effect.flatMap((a) =>
          a.missing !== undefined
            ? Effect.fail(a.missing)
            : a.target === undefined
              ? Effect.fail(new StartupFailedError({ detail: "no backend selection" }))
              : Effect.succeed(a.target)
        )
      )
  }

  private doSwitch(
    life: Life,
    modelId: string,
    key: string
  ): Effect.Effect<readonly [Demand, RuntimeFailure | undefined], never, Spawner> {
    const self = this
    const d = this.d
    let demand: Demand = ZERO
    const run = Effect.gen(function* () {
      const t = yield* self.launchTarget(life, modelId)
      demand = yield* self.demand(t)
      // As TS activateModel: the switch must fit (crediting the running backend), then the model
      // becomes active, then it is installed and started. A start that fails leaves it active. The
      // legacy catalog variant keeps the TS install check; other variants were installed (or
      // refused) by the gate.
      const spec = d.catalog.byId(modelId)
      let installErr: RuntimeFailure | undefined
      if (spec !== undefined && !t.imported && t.variant?.id === "default") {
        const r = yield* Effect.result(self.ensureInstalled(life, modelId))
        if (Result.isFailure(r)) installErr = r.failure
      }
      const previous = d.config().active[d.kind] ?? ""
      const switching = previous !== modelId
      const preflight = installErr === undefined || preflightsFromCatalog(d.modality, spec, t)
      if (preflight) {
        const pre = yield* Effect.result(d.memory.checkAdmission(demand, [d.modality]))
        if (Result.isFailure(pre)) {
          let context: ReadonlyArray<readonly [string, unknown]> = []
          if (switching) {
            context = [
              ["stage", "switch-preflight"],
              ["from_model", previous],
              ["to_model", modelId]
            ]
          } else if (d.modality === "video") {
            // TS checks a stopped video runtime before starting it.
            context = [
              ["stage", "start-preflight"],
              ["model", modelId]
            ]
          }
          yield* logAdmissionRejected(d.modality, pre.failure, context)
          return yield* Effect.fail(pre.failure)
        }
      }
      if (d.activate !== undefined && !t.imported) yield* d.activate(d.kind, modelId)
      if (installErr !== undefined) return yield* Effect.fail(installErr)
      const prev = self.cur
      self.cur = undefined
      if (prev !== undefined) {
        yield* self.stopBackend(prev, STOP_SWITCH)
        if (preflight && switching && previous !== "" && !life.done) {
          const settled = yield* Effect.result(
            life.bound(settleAfterStop(d.memory, demand, hookSettleLimit(d.hooks), hookSettleInterval(d.hooks)))
          )
          if (Result.isFailure(settled)) {
            if (life.done) return yield* Effect.fail(life.cause!) // ended on purpose: nothing is rolled back
            const refused = settled.failure
            if (refused instanceof AdmissionError && (yield* self.rollBack(previous, modelId, refused))) {
              return yield* Effect.fail(settled.failure)
            }
          }
        }
      }
      if (life.done) return yield* Effect.fail(life.cause!)
      const started = yield* Effect.result(self.start(life, t, demand))
      if (Result.isFailure(started)) {
        if (life.done) return yield* Effect.fail(life.cause!)
        return yield* Effect.fail(started.failure)
      }
      const b = started.success
      b.key = key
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
    })
    return Effect.result(run).pipe(Effect.map((r) => [demand, Result.isFailure(r) ? r.failure : undefined] as const))
  }

  /**
   * Reinstates the previous active model after a switch whose memory never settled (TS
   * rollBackRejectedSwitch). False when the configuration moved on meanwhile; the switch then goes
   * ahead. The previous model was running, so it is reloaded once memory admits it.
   */
  private rollBack(previous: string, requested: string, err: AdmissionError): Effect.Effect<boolean, never, Spawner> {
    const self = this
    const d = this.d
    return Effect.gen(function* () {
      const cfg = d.config()
      if (
        d.activate === undefined ||
        cfg.active[d.kind] !== requested ||
        !(cfg.selected[d.kind] ?? []).includes(previous)
      ) {
        return false
      }
      yield* d.activate(d.kind, previous)
      yield* logRolledBack(d.modality, previous, requested, true, err)
      if (!self.closed) {
        // close waits for the reload, and ends it
        self.life ??= new Life()
        self.fork(self.reloads, self.reloadRestored(self.life, previous))
      }
      return true
    })
  }

  /** Starts a rolled-back model once memory admits it, unless something else started meanwhile. */
  reloadRestored(life: Life, modelId: string): Effect.Effect<void, never, Spawner> {
    const self = this
    const d = this.d
    const failed = (err: unknown) =>
      Effect.logWarning("Restored model could not be reloaded; it will start on demand.").pipe(
        Effect.annotateLogs({
          event: "model.switch-restore-failed",
          category: "runtime",
          component: MODALITY_COMPONENTS[d.modality] ?? d.modality,
          runtime: d.modality,
          error: errorText(err),
          attributes: new Group([["model", modelId]])
        })
      )
    return Effect.gen(function* () {
      const t = yield* Effect.result(self.launchTarget(life, modelId))
      if (Result.isFailure(t)) {
        if (!life.done) yield* failed(t.failure)
        return
      }
      const demand = yield* self.demand(t.success)
      const settled = yield* Effect.result(
        life.bound(settleAfterStop(d.memory, demand, hookSettleLimit(d.hooks), hookSettleInterval(d.hooks)))
      )
      if (Result.isFailure(settled)) {
        if (!life.done) yield* failed(settled.failure) // close ended it: nothing to report
        return
      }
      const idle =
        self.cur === undefined &&
        !self.switching &&
        !self.closed &&
        self.queue.length === 0 &&
        d.config().active[d.kind] === modelId
      if (!idle) return
      const l = yield* Effect.result(life.bound(self.acquire(modelId)))
      if (Result.isFailure(l)) {
        if (!life.done) yield* failed(l.failure)
        return
      }
      l.success.release()
    })
  }

  private ensureInstalled(life: Life, modelId: string): Effect.Effect<void, RuntimeFailure> {
    const self = this
    return Effect.gen(function* () {
      const spec = self.d.catalog.byId(modelId)
      if (spec !== undefined && (yield* installation(spec, self.d.modelsDir)).complete) return
      if (self.d.install === undefined) return yield* new NotInstalledError({ modelId })
      yield* life.bound(self.d.install(modelId))
    })
  }

  // ---- demand ------------------------------------------------------------------------------

  /** The memory the backend is admitted with: its estimate, or what it was seen to need if that is more. */
  demand(t: Target): Effect.Effect<Demand> {
    const self = this
    return Effect.gen(function* () {
      const estimate = self.estimatedDemand(t)
      const d =
        process.platform === "win32" && cpuOnlyBackend(t.backend)
          ? { ...estimate, hostBytes: Math.max(estimate.hostBytes, estimate.unifiedBytes), acceleratorBytes: 0 }
          : estimate
      const spec = self.d.catalog.byId(t.modelId)
      const sha = spec === undefined ? "" : (primary(spec)?.sha256 ?? "")
      const store = self.d.store
      if (spec === undefined || t.imported || sha === "" || store === undefined) return d
      const peaks = yield* Effect.result(store.observedPeaks(t.modelId, sha))
      if (Result.isFailure(peaks)) {
        yield* Effect.logWarning("Could not read what this model was seen to need; using its estimate.").pipe(
          Effect.annotateLogs({
            event: "memory.observed-read-failed",
            model: t.modelId,
            error: errorText(peaks.failure)
          })
        )
        return d
      }
      return raiseToObserved(d, peaks.success, mediaShape(t.backend.id))
    })
  }

  /**
   * The catalog estimate for catalog models, the declared rule for custom backends, otherwise the
   * weights plus a fixed runtime allowance (an estimate, labelled so).
   */
  estimatedDemand(t: Target): Demand {
    if (t.backend.adapter === "process-openai/v1" && t.backend.launch?.memory !== undefined) {
      return declaredDemand(weightsBytes(t), t.backend)
    }
    const spec = this.d.catalog.byId(t.modelId)
    if (spec !== undefined && !t.imported) {
      const d = catalogServiceDemand(this.d.catalog, spec, weightsBytes(t))
      if (d.unifiedBytes > 0) return d
    }
    const b = weightsBytes(t) + GIB
    return { unifiedBytes: b, hostBytes: b, acceleratorBytes: b, confidence: "estimated" }
  }

  // ---- the backend -------------------------------------------------------------------------

  /** The executable for name: the backend's own command, an override, or the managed pin. */
  binary(life: Life, name: string, t: Target): Effect.Effect<string, RuntimeFailure> {
    const command = t.backend.launch?.command ?? ""
    if (command !== "") return Effect.succeed(command)
    const override = this.d.binaries[name] ?? ""
    if (override !== "") return Effect.succeed(override)
    // An ended switch says so, whether or not this platform has a pin.
    if (life.done) return Effect.fail(life.cause!)
    return life
      .bound(
        ensureBinary(
          this.d.runtimesDir,
          name === "sd-server" && t.backend.runtime?.executable === "sd-server-cuda" ? "sd-server-cuda" : name
        )
      )
      .pipe(Effect.mapError((e) => (life.done ? life.cause! : failure(errorText(e)))))
  }

  private commandContext(): CommandContext & SpeechContext & VideoContext {
    const d = this.d
    return {
      modality: d.modality,
      spec: (t) => this.specFor(t),
      binary: (life, name, t) => this.binary(life, name, t),
      store: d.store,
      rootDir: d.rootDir,
      runtimesDir: d.runtimesDir,
      cacheDir: d.cacheDir,
      allowExperimental: () => d.config().allowExperimental,
      topology: () => d.memory.topology(),
      verify: d.verify ?? defaultVerify,
      acceleratorBytes: (t) => Effect.map(this.demand(t), (x) => x.acceleratorBytes)
    }
  }

  /** The backend command for the target's adapter. */
  command(life: Life, t: Target, host: string, port: number): Effect.Effect<ServiceCommand, RuntimeFailure> {
    const d = t.backend
    const m = this.d.modality
    const c = this.commandContext()
    const w = weights(t)
    const file = typeof w === "string" ? join(t.dir, w) : ""
    switch (d.adapter) {
      case "whisper-server/v1": {
        if (m !== "stt") break
        return this.binary(life, "whisper-server", t).pipe(
          Effect.mapError((e) => failure(`${d.name} is not installed on this device: ${errorText(e)}`)),
          Effect.map((bin) => ({
            name: "whisper-server",
            bin,
            dir: "",
            args: ["--model", file, "--host", host, "--port", String(port)],
            env: undefined,
            health: "/health",
            startupMs: 0
          }))
        )
      }
      case "crispasr/v1":
        if (m !== "tts") break
        return crispasrCommand(c, life, t, host, port, file)
      case "tts-server/v1":
        if (m !== "tts") break
        return ttsServerCommand(c, life, t, host, port, file)
      case "sd-server/v1":
        if (m === "video") return sdVideoCommand(c, life, t, host, port)
        if (m !== "image") break
        return sdServerCommand(c, life, t, host, port, file)
      case "process-openai/v1": {
        const l = d.launch
        if (l === undefined) break
        const values = {
          "{model}": file,
          "{model_dir}": t.dir,
          "{host}": host,
          "{port}": String(port),
          "{ctx}": "0",
          "{projector}": ""
        }
        return Effect.succeed({
          name: d.id,
          bin: l.command,
          dir: "",
          args: l.args.map((a) => replaceTemplates(a, values)),
          env: undefined,
          health: l.healthPath === "" ? "/health" : l.healthPath,
          startupMs: 0
        })
      }
    }
    return Effect.fail(failure(`${d.name} (adapter ${d.adapter}) does not run ${taskOf(m)} models`))
  }

  private start(life: Life, t: Target, demand: Demand): Effect.Effect<SvcBackend, RuntimeFailure, Spawner> {
    const self = this
    const d = this.d
    const fail = (err: unknown) =>
      Effect.gen(function* () {
        const detail = errorText(err)
        yield* logStartFailed(d.modality, detail)
        return yield* Effect.fail<RuntimeFailure>(
          t.manual || t.imported
            ? new BackendStartError({ backendId: t.backend.id, detail })
            : new StartupFailedError({ detail })
        )
      })
    return Effect.gen(function* () {
      if (!runsHere(t.backend)) return yield* fail(`${t.backend.name} has no build for ${process.platform}/${goArch()}`)
      const host = backendHost(d.host)
      const port = d.port
      const cmd = yield* Effect.result(self.command(life, t, host, port))
      if (Result.isFailure(cmd)) {
        if (cmd.failure instanceof LaunchError) return yield* Effect.fail(cmd.failure)
        return yield* fail(cmd.failure)
      }
      const { name, bin, dir, args, env, health, startupMs } = cmd.success
      const free = yield* Effect.result(checkPortFree(host, port))
      if (Result.isFailure(free)) return yield* fail(free.failure)
      const reserved = yield* Effect.result(d.memory.reserve(d.modality, demand))
      if (Result.isFailure(reserved)) {
        if (life.done) return yield* Effect.fail(life.cause!) // ended on purpose, not refused for memory
        const e = reserved.failure
        if (e instanceof ReservationExistsError) return yield* failure(e.message)
        yield* logAdmissionRejected(d.modality, e, [], name)
        return yield* Effect.fail(e)
      }
      const res = reserved.success
      yield* Effect.logInfo(`Starting ${name} for ${t.modelId}.`).pipe(
        Effect.annotateLogs({
          event: "runtime.starting",
          runtime: d.modality,
          model_id: t.modelId,
          backend_id: t.backend.id,
          demand_bytes: demand.unifiedBytes,
          demand_confidence: demand.confidence
        })
      )
      const started = yield* Effect.result(
        spanned("localbase.backend.start", name, startProcess(name, bin, args, { cwd: dir, env }))
      )
      if (Result.isFailure(started)) {
        res.release()
        return yield* fail(started.failure)
      }
      const proc = started.success
      yield* recordBackend(d.rootDir, d.modality, port, proc.pid, Deferred.await(proc.done))
      proc.foreignListenerOK = t.backend.launch !== undefined
      const base = `http://${joinHostPort(host, port)}`
      const budget = startupMs > 0 ? startupMs : d.startupMs
      const healthy = yield* Effect.result(
        spanned("localbase.backend.model_load", name, life.bound(proc.waitHealthy(base + health, budget)))
      )
      if (Result.isFailure(healthy)) {
        yield* proc.stop(LOAD_STOP_GRACE_MS)
        res.release()
        return yield* fail(healthy.failure)
      }
      res.materialize(proc.pid)
      yield* Effect.logInfo(`${name} is ready for ${t.modelId}.`).pipe(
        Effect.annotateLogs({ event: "runtime.ready", runtime: d.modality, model_id: t.modelId, pid: proc.pid })
      )
      const b: SvcBackend = {
        modelId: t.modelId,
        key: "",
        target: t,
        proc,
        res,
        baseUrl: base,
        stop: Deferred.makeUnsafe<void>(),
        sampling: new Life(),
        stopped: undefined,
        emergency: false
      }
      return b
    })
  }

  /** Stops b, once, whoever comes first; a caller that comes second waits until the memory is released. */
  /** @internal */
  stopBackend(b: SvcBackend, reason: string): Effect.Effect<void> {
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
        yield* logStopped(self.d.modality, b.modelId, reason, b.res.bytes(), b.proc.pid)
        b.res.release()
      }).pipe(Effect.ensuring(Deferred.succeed(stopped, undefined)), Effect.uninterruptible)
    })
  }

  /**
   * Samples the observed peak of catalog models (macOS), by backend, and clears the slot when the
   * backend exits on its own; the next request starts it again.
   */
  private watch(b: SvcBackend): Effect.Effect<void, never, Spawner> {
    const self = this
    const d = this.d
    const hooks = d.hooks
    const spec = d.catalog.byId(b.modelId)
    const sha = spec === undefined ? "" : (primary(spec)?.sha256 ?? "")
    const record = sha !== "" && !b.target.imported && process.platform === "darwin" && d.store !== undefined
    const shape = mediaShape(b.target.backend.id)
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
        const store = d.store!
        const written = yield* Effect.result(
          store.recordObservedPeak({
            modelId: b.modelId,
            artifactSha256: sha,
            launchShape: shape,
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
          if (self.cur === b) {
            self.cur = undefined
            yield* Effect.logWarning(`The ${d.modality} backend exited; the next request starts it again.`).pipe(
              Effect.annotateLogs({
                event: "runtime.exited",
                runtime: d.modality,
                model_id: b.modelId,
                error: b.proc.exitErr()
              })
            )
            if (b.stopped === undefined) {
              const stopped = Deferred.makeUnsafe<void>()
              b.stopped = stopped
              b.sampling.cancel(unavailable())
              yield* logStopped(d.modality, b.modelId, STOP_CRASH, b.res.bytes(), b.proc.pid)
              b.res.release()
              yield* Deferred.succeed(stopped, undefined)
            }
          }
          return
        }
        yield* sample
      }
    }).pipe(Effect.ensuring(Effect.sync(() => b.sampling.cancel(unavailable()))))
  }

  // ---- questions ---------------------------------------------------------------------------

  /**
   * What a request for id would meet now, computed as a switch does, changing nothing and without
   * installing. A memory refusal comes before a missing install where the real path preflights
   * from the catalog (TS). assumeInstalled answers the memory question alone. `missing` is the
   * install a request would still need when memory admits it, or that it needs first (then the preview
   * is empty: memory was not asked).
   */
  previewAdmission(
    id: string,
    assumeInstalled: boolean
  ): Effect.Effect<
    { readonly preview: AdmissionPreview; readonly demand: Demand; readonly missing: RuntimeFailure | undefined },
    RuntimeFailure
  > {
    const self = this
    const d = this.d
    return Effect.gen(function* () {
      const gate = d.gate
      if (gate === undefined) return yield* new StartupFailedError({ detail: "no backend selection" })
      const a = yield* gate(id, false)
      const t = a.target
      let missing: RuntimeFailure | undefined
      if (a.missing !== undefined) {
        // The selected variant's files aren't here, and a preview doesn't fetch them: sized from the
        // variant's pinned file sizes.
        if (!(a.missing instanceof NotInstalledError) || t === undefined) return yield* Effect.fail(a.missing)
        if (!assumeInstalled) missing = a.missing
      }
      if (t === undefined) return yield* new StartupFailedError({ detail: "no backend selection" })
      const demand = yield* self.demand(t)
      const spec = d.catalog.byId(id)
      if (spec !== undefined && !t.imported && t.variant?.id === "default" && !assumeInstalled) {
        if (!(yield* installation(spec, d.modelsDir)).complete) missing = new NotInstalledError({ modelId: id })
      }
      if (missing !== undefined && !preflightsFromCatalog(d.modality, spec, t)) {
        // Go returns the demand it estimated along with the refusal, so a preview still says how sure it is.
        return { preview: NO_PREVIEW, demand, missing }
      }
      let p = yield* d.memory.preview(demand, [d.modality, ...(d.recovery?.idleIds(d.modality) ?? [])])
      if (self.running() === id) p = { ...p, err: undefined } // already loaded: nothing to admit
      return { preview: p, demand, missing: p.err === undefined ? missing : undefined }
    })
  }

  /** Refuses a catalog model whose files are incomplete when installing is not allowed (TS assertModelInstallConsent). */
  installConsent(modelId: string): Effect.Effect<void, NotInstalledError> {
    const self = this
    return Effect.gen(function* () {
      const spec = self.d.catalog.byId(modelId)
      if (spec === undefined) return
      if ((yield* installation(spec, self.d.modelsDir)).complete || self.d.install !== undefined) return
      return yield* new NotInstalledError({ modelId })
    })
  }

  /** The request count behind Busy: a backend runs one at a time. */
  activity(): { readonly inFlight: number; readonly queued: number } {
    return { inFlight: this.busy && !this.switching ? 1 : 0, queued: this.queue.length }
  }

  /** The service for /health (the LLM's Snapshot fields). */
  snapshot(): Snapshot {
    let state = "idle"
    let modelId = ""
    if (this.closed) state = "stopping"
    else if (this.switching) state = "starting"
    else if (this.cur !== undefined) {
      state = "running"
      modelId = this.cur.modelId
    }
    return {
      state,
      modelId,
      slots: 0,
      active: 0,
      waiting: this.queue.length,
      capacity: this.d.queueCapacity,
      accepting: !this.closed
    }
  }

  /** The resident model, "" without one. */
  running(): string {
    return this.cur?.modelId ?? ""
  }

  /** The running backend's pid, 0 without one (tests and diagnostics). */
  runningPid(): number {
    return this.cur?.proc.pid ?? 0
  }

  /** A start failed and nothing runs. */
  startFailed(): boolean {
    return this.failed
  }

  // ---- stopping ----------------------------------------------------------------------------

  /** Rejects queued work with reason and stops the backend, busy or not (memory critical). */
  emergencyStop(reason: RuntimeFailure): Effect.Effect<void> {
    const self = this
    return Effect.suspend(() => {
      for (const w of self.queue.splice(0)) answer(w, reason)
      self.cancelSwitch?.cancel(reason)
      const b = self.cur
      self.cur = undefined
      if (b === undefined) return Effect.void
      b.emergency = true
      return self.stopBackend(b, STOP_MEMORY)
    })
  }

  /** Ends a load in flight and starts no other, as on the LLM. */
  stopLoads(): void {
    this.stopping = true
    this.cancelSwitch?.cancel(unavailable())
    this.pump()
  }

  /** Stops the backend after in-flight switches and reloads finish. */
  close(): Effect.Effect<void> {
    const self = this
    return Effect.gen(function* () {
      self.closed = true
      for (const w of self.queue.splice(0)) answer(w, unavailable())
      self.cancelSwitch?.cancel(unavailable())
      self.life?.cancel(unavailable())
      yield* awaitAll(self.reloads)
      yield* awaitAll(self.switches)
      const b = self.cur
      self.cur = undefined
      if (b !== undefined) yield* self.stopBackend(b, STOP_SHUTDOWN)
      yield* awaitAll(self.watches)
    })
  }

  // ---- unload ------------------------------------------------------------------------------

  /**
   * Drains and stops the service's model; see LLM.unload. A service runs one request at a time, so
   * in flight is 0 or 1.
   */
  unload(modelId: string, waitMs: number): Effect.Effect<number, RuntimeFailure> {
    const self = this
    const inFlight = () => (self.busy ? 1 : 0)
    return Effect.gen(function* () {
      const b = self.cur
      if (b === undefined || b.modelId !== modelId) return yield* new NotLoadedError()
      if (self.switching || (self.unloading !== "" && self.unloading !== modelId) || (waitMs <= 0 && self.busy)) {
        return yield* new BusyError({ modelId, inFlight: inFlight() })
      }
      self.unloading = modelId
      self.unloaders++
      for (const w of [...self.queue]) if (w.model === modelId && !w.done) self.fail(w, new UnloadingError())
      const deadline = Date.now() + waitMs
      while (true) {
        if (self.cur !== b) {
          self.endUnload()
          return 0
        }
        if (!self.busy && !self.switching && !self.claimed) {
          self.cur = undefined
          self.claimed = true
          const freed = b.res.bytes()
          yield* self.stopBackend(b, STOP_UNLOAD)
          self.claimed = false
          self.endUnload()
          return freed
        }
        if (Date.now() > deadline) {
          const n = inFlight()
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

  private endUnload(): void {
    if (--this.unloaders === 0) this.unloading = ""
    this.pump()
  }

  // ---- idle recovery -----------------------------------------------------------------------

  runtimeId(): string {
    return this.d.modality
  }

  idle(): boolean {
    return (
      this.cur !== undefined &&
      !this.busy &&
      !this.claimed &&
      !this.closed &&
      !this.switching &&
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
    this.cur = undefined
    return b === undefined ? Effect.void : this.stopBackend(b, STOP_MEMORY)
  }

  unclaim(): void {
    if (this.claimed) {
      this.claimed = false
      this.pump()
    }
  }
}

const awaitAll = (set: Set<Fiber.Fiber<unknown, unknown>>): Effect.Effect<void> =>
  Effect.suspend(() => (set.size === 0 ? Effect.void : Effect.asVoid(Fiber.awaitAll([...set]))))
