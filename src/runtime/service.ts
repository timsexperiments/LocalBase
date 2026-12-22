// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A media runtime: the one resident backend of a non-LLM modality (stt, tts, image, video), a FIFO
 * queue in front of it, admission before a start, model switches with preflight, settle, rollback
 * and reload, and a restart on the next request after a crash. Requests run one at a time.
 *
 * State changes are synchronous code, so each is atomic without a lock. Work that outlives a request
 * runs in fibers that close waits for.
 */
import { Effect, Result } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import type { Catalog } from "../catalog/catalog.ts"
import { installation } from "../catalog/download.ts"
import { primary, type Spec } from "../catalog/spec.ts"
import { AdmissionError } from "../memory/admission.ts"
import type { AdmissionPreview, Controller } from "../memory/controller.ts"
import type { Demand } from "../memory/estimate.ts"
import { hasTask } from "../models/model.ts"
import { Group } from "../obs/handler.ts"
import { joinHostPort } from "../shared/address.ts"
import { errorText } from "../shared/errors.ts"
import type { Config } from "../store/config.ts"
import type { Store } from "../store/handle.ts"
import { type Backend, type Hooks, launch, settle, startFailed, stopBackend, watchBackend } from "./backend.ts"
import { ensureBinary } from "./binaries.ts"
import type { ServiceCommand } from "./command.ts"
import {
  failure,
  LaunchError,
  ModelNotFoundError,
  NotConfiguredError,
  NotInstalledError,
  QueueFullError,
  type RuntimeFailure,
  StartupFailedError,
  unavailable,
  UnloadingError
} from "./errors.ts"
import {
  logAdmissionRejected,
  logRolledBack,
  MODALITY_COMPONENTS,
  STOP_CANCEL,
  STOP_MEMORY,
  STOP_SHUTDOWN,
  STOP_SWITCH,
  STOP_UNLOAD
} from "./events.ts"
import { type Fibers, scopedRuntime } from "./fibers.ts"
import { Life } from "./life.ts"
import { configuredIds, type Snapshot } from "./llm.ts"
import { backendHost, mediaShape } from "./plan.ts"
import type { IdlePeer, IdleRecovery } from "./recovery.ts"
import { serviceCommand } from "./serviceCommand.ts"
import { estimatedDemand, serviceDemand } from "./serviceDemand.ts"
import { type Gate, platformName, runsHere, type Target, taskOf } from "./target.ts"
import { UnloadGate } from "./unload.ts"
import { defaultVerify, type Verify } from "./video.ts"
import { answer, newQueued, type Queued, removeQueued, waitQueued } from "./waitqueue.ts"

type Spawner = ChildProcessSpawner.ChildProcessSpawner

const DEFAULT_QUEUE_CAPACITY = 16
const DEFAULT_QUEUE_TIMEOUT_MS = 60_000
const DEFAULT_STARTUP_MS = 60_000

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
  /** Overrides managed executables by name (tests use a fake server). */
  binaries: Readonly<Record<string, string>>
  queueCapacity: number
  queueTimeoutMs: number
  install?: ((modelId: string) => Effect.Effect<void, RuntimeFailure>) | undefined
  startupMs: number
  /** Persists the active model after a switch. */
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

interface SvcBackend extends Backend {
  readonly target: Target
}

/** Exclusive use of the resident backend for one request. */
export class ServiceLease {
  private released = false
  /** How long the request waited, excluding its own model's activation. */
  waitedMs = 0

  constructor(
    private readonly s: Service,
    private readonly b: SvcBackend,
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

  /** Whether the lease's runtime was stopped because memory turned critical. */
  interrupted(): boolean {
    return this.b.emergency
  }

  /** Stops the backend under a cancelled job; the next one starts it again. The lease stays held. */
  kill(): Effect.Effect<void> {
    return this.s.stopBackend(this.b, STOP_CANCEL)
  }
}

type Waiter = Queued<ServiceLease, RuntimeFailure>

/**
 * A catalog image or stt model with missing files is still sized from the catalog, so a memory
 * refusal comes before the install. tts has no such preflight.
 */
const preflightsFromCatalog = (modality: string, spec: Spec | undefined, t: Target): boolean =>
  spec !== undefined && !t.imported && (modality === "image" || modality === "stt")

/** The preview when memory was not asked. */
const NO_PREVIEW: AdmissionPreview = {
  requestedBytes: 0,
  reserveBytes: 0,
  availableBytes: 0,
  poolId: "",
  err: undefined
}

const noSelection = () => new StartupFailedError({ detail: "no backend selection" })

export class Service implements IdlePeer {
  private cur: SvcBackend | undefined
  /** @internal */ busy = false
  private readonly queue: Array<Waiter> = []
  private closed = false
  private failed = false
  /** A model is being stopped or started. */
  private switching = false
  /** Idle recovery or an unload is stopping the backend; requests are held. */
  private claimed = false
  private readonly unloads = new UnloadGate(() => this.pump())
  private cancelSwitch: Life | undefined
  /** The gateway is stopping: no model starts. */
  private stopping = false
  /** Ended by close, with any rolled-back model reloading in the background. */
  private readonly life = new Life()
  private constructor(
    readonly d: ServiceDeps,
    private readonly fibers: Readonly<Record<"switches" | "watches" | "reloads", Fibers>>
  ) {
    if (d.queueCapacity <= 0) d.queueCapacity = DEFAULT_QUEUE_CAPACITY
    if (d.queueTimeoutMs <= 0) d.queueTimeoutMs = DEFAULT_QUEUE_TIMEOUT_MS
    if (d.startupMs <= 0) d.startupMs = DEFAULT_STARTUP_MS
  }

  static make(d: ServiceDeps): Effect.Effect<Service, never, Spawner> {
    return scopedRuntime(["switches", "watches", "reloads"], (fibers) => new Service(d, fibers))
  }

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
  readonly resolve = Effect.fn("service.resolve")({ self: this }, function* (model: string): Effect.fn.Return<
    string,
    RuntimeFailure
  > {
    const cfg = this.d.config()
    const id = model === "" ? (cfg.active[this.d.kind] ?? "") : model
    if (id === "") return yield* new NotConfiguredError()
    if (configuredIds(cfg, this.d.kind).includes(id)) return id
    if (this.d.gate !== undefined) {
      const a = yield* Effect.result(this.d.gate(id, false))
      const t = Result.isSuccess(a) ? a.success.target : undefined
      if (t?.imported && t.model !== undefined && hasTask(t.model, taskOf(this.d.modality))) return id
    }
    return yield* new ModelNotFoundError()
  })

  // ---- the queue ---------------------------------------------------------------------------

  /** Waits for exclusive use of modelId's backend, starting or switching it first. */
  readonly acquire = Effect.fn("service.acquire")({ self: this }, function* (modelId: string): Effect.fn.Return<
    ServiceLease,
    RuntimeFailure
  > {
    const start = Date.now()
    let key = yield* this.d.selectionKey?.(modelId) ?? Effect.succeed("")
    if (this.d.extraKey !== undefined) key += `|${yield* this.d.extraKey()}`
    if (this.closed) return yield* unavailable()
    if (this.unloads.model === modelId) return yield* new UnloadingError()
    if (this.queue.length >= this.d.queueCapacity) return yield* new QueueFullError()
    const w = newQueued<ServiceLease, RuntimeFailure>(modelId, key)
    this.queue.push(w)
    this.pump()
    const lease = yield* waitQueued(
      this.queue,
      w,
      this.d.queueTimeoutMs,
      () => this.pump(),
      (l) => Effect.sync(() => l.release())
    )
    lease.waitedMs = w.dispatched - start
    return lease
  })

  private fail(w: Waiter, err: RuntimeFailure): void {
    removeQueued(this.queue, w)
    answer(w, err)
  }

  /** Dispatches the head of the queue. */
  pump(): void {
    while (this.queue.length > 0 && !this.busy && !this.claimed && !this.closed && this.unloads.model === "") {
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
      this.fibers.switches.fork(this.switchTo(life, head.model, head.key))
      return
    }
  }

  // ---- switching ---------------------------------------------------------------------------

  private readonly switchTo = Effect.fn("service.switch")(
    { self: this },
    function* (life: Life, modelId: string, key: string) {
      const attempt = this.attemptSwitch(life, modelId, key)
      const err: RuntimeFailure | undefined = yield* (
        this.d.recovery === undefined
          ? Effect.map(attempt, ([, e]) => e)
          : this.d.recovery.retryAfterRecovery(life, this.d.modality, attempt)
      ).pipe(Effect.catchDefect((defect) => Effect.succeed(failure(errorText(defect)))))
      this.busy = false
      this.switching = false
      this.cancelSwitch = undefined
      this.failed = err !== undefined && this.cur === undefined && !life.done // an eviction is not a failed start
      if (err !== undefined) {
        while (this.queue.length > 0 && this.queue[0]!.model === modelId && this.queue[0]!.key === key) {
          this.fail(this.queue[0]!, err)
        }
      }
      this.pump()
    }
  )

  /** One try at a switch: the demand it was admitted with and why it failed, if it did. */
  private attemptSwitch(life: Life, modelId: string, key: string) {
    const attempted: { demand: Demand } = {
      demand: { unifiedBytes: 0, hostBytes: 0, acceleratorBytes: 0, confidence: "" }
    }
    return Effect.map(
      Effect.result(this.doSwitch(life, modelId, key, attempted)),
      (r) => [attempted.demand, Result.isFailure(r) ? r.failure : undefined] as const
    )
  }

  /** Resolves the model through the gate for a launch; a launch's download ends with its life. */
  private readonly launchTarget = Effect.fnUntraced(
    { self: this },
    function* (life: Life, modelId: string): Effect.fn.Return<Target, RuntimeFailure> {
      if (this.d.gate === undefined) return yield* noSelection()
      const a = yield* life.bound(this.d.gate(modelId, true))
      if (a.missing !== undefined) return yield* Effect.fail(a.missing)
      return a.target ?? (yield* noSelection())
    }
  )

  /**
   * The switch must fit (crediting the running backend), then the model becomes active, then it is
   * installed and started. A start that fails leaves it active.
   */
  private readonly doSwitch = Effect.fnUntraced(
    { self: this },
    function* (
      life: Life,
      modelId: string,
      key: string,
      attempted: { demand: Demand }
    ): Effect.fn.Return<void, RuntimeFailure, Spawner> {
      const d = this.d
      const t = yield* this.launchTarget(life, modelId)
      const demand = (attempted.demand = yield* this.demand(t))
      // Only the default variant is checked here; the gate installs or refuses the others.
      const spec = d.catalog.byId(modelId)
      let installErr: RuntimeFailure | undefined
      if (spec !== undefined && !t.imported && t.variant?.id === "default") {
        const r = yield* Effect.result(this.ensureInstalled(life, modelId))
        if (Result.isFailure(r)) installErr = r.failure
      }
      const previous = d.config().active[d.kind] ?? ""
      const preflight = installErr === undefined || preflightsFromCatalog(d.modality, spec, t)
      if (preflight) yield* this.preflight(demand, previous, modelId)
      if (d.activate !== undefined && !t.imported) yield* d.activate(d.kind, modelId)
      if (installErr !== undefined) return yield* Effect.fail(installErr)
      const prev = this.cur
      this.cur = undefined
      if (prev !== undefined) {
        yield* this.stopBackend(prev, STOP_SWITCH)
        if (preflight && previous !== modelId && previous !== "" && !life.done) {
          yield* this.settleSwitch(life, demand, previous, modelId)
        }
      }
      if (life.done) return yield* Effect.fail(life.cause!)
      const started = yield* Effect.result(this.start(life, t, demand))
      if (Result.isFailure(started)) return yield* Effect.fail(life.cause ?? started.failure)
      const b = started.success
      b.key = key
      if (this.closed) {
        yield* this.stopBackend(b, STOP_SHUTDOWN)
        return yield* unavailable()
      }
      if (life.done) {
        b.emergency = true
        yield* this.stopBackend(b, STOP_MEMORY)
        return yield* Effect.fail(life.cause!)
      }
      this.cur = b
      this.fibers.watches.fork(this.watch(b))
    }
  )

  private readonly preflight = Effect.fnUntraced(
    { self: this },
    function* (demand: Demand, previous: string, modelId: string) {
      const { memory, modality } = this.d
      const pre = yield* Effect.result(memory.checkAdmission(demand, [modality]))
      if (Result.isSuccess(pre)) return
      let context: ReadonlyArray<readonly [string, unknown]> = []
      if (previous !== modelId) {
        context = [
          ["stage", "switch-preflight"],
          ["from_model", previous],
          ["to_model", modelId]
        ]
      } else if (modality === "video") {
        context = [
          ["stage", "start-preflight"],
          ["model", modelId]
        ]
      }
      yield* logAdmissionRejected(modality, pre.failure, context)
      return yield* Effect.fail(pre.failure)
    }
  )

  /** Waits for the stopped model's memory. If it never returns, that model is made active again. */
  private readonly settleSwitch = Effect.fnUntraced(
    { self: this },
    function* (
      life: Life,
      demand: Demand,
      previous: string,
      requested: string
    ): Effect.fn.Return<void, RuntimeFailure, Spawner> {
      const settled = yield* Effect.result(life.bound(settle(this.d.memory, demand, this.d.hooks)))
      if (Result.isSuccess(settled)) return
      if (life.done) return yield* Effect.fail(life.cause!) // ended on purpose: nothing is rolled back
      const refused = settled.failure
      if (refused instanceof AdmissionError && (yield* this.rollBack(previous, requested, refused))) {
        return yield* Effect.fail(refused)
      }
    }
  )

  /**
   * False when the configuration moved on meanwhile; the switch then goes ahead. The previous model
   * was running, so it is reloaded once memory admits it.
   */
  private readonly rollBack = Effect.fnUntraced(
    { self: this },
    function* (previous: string, requested: string, err: AdmissionError) {
      const d = this.d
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
      if (!this.closed) this.fibers.reloads.fork(this.reloadRestored(this.life, previous))
      return true
    }
  )

  /** Starts a rolled-back model once memory admits it, unless something else started meanwhile. */
  readonly reloadRestored = Effect.fn("service.reloadRestored")(
    { self: this },
    function* (life: Life, modelId: string) {
      const d = this.d
      const reload = Effect.gen({ self: this }, function* () {
        const t = yield* this.launchTarget(life, modelId)
        const demand = yield* this.demand(t)
        yield* life.bound(settle(d.memory, demand, d.hooks))
        const idle =
          this.cur === undefined &&
          !this.switching &&
          !this.closed &&
          this.queue.length === 0 &&
          d.config().active[d.kind] === modelId
        if (idle) yield* life.bound(Effect.map(this.acquire(modelId), (lease) => lease.release()))
      })
      yield* reload.pipe(
        // A failure after close ended the reload is nothing to report.
        Effect.catch((err) =>
          life.done
            ? Effect.void
            : Effect.logWarning("Restored model could not be reloaded; it will start on demand.").pipe(
                Effect.annotateLogs({
                  event: "model.switch-restore-failed",
                  category: "runtime",
                  component: MODALITY_COMPONENTS[d.modality] ?? d.modality,
                  runtime: d.modality,
                  error: errorText(err),
                  attributes: new Group([["model", modelId]])
                })
              )
        )
      )
    }
  )

  private readonly ensureInstalled = Effect.fnUntraced(
    { self: this },
    function* (life: Life, modelId: string): Effect.fn.Return<void, RuntimeFailure> {
      const { catalog, modelsDir, install } = this.d
      const spec = catalog.byId(modelId)
      if (spec !== undefined && (yield* installation(spec, modelsDir)).complete) return
      if (install === undefined) return yield* new NotInstalledError({ modelId })
      yield* life.bound(install(modelId))
    }
  )

  // ---- demand and command ------------------------------------------------------------------

  demand(t: Target): Effect.Effect<Demand> {
    return serviceDemand(this.d.catalog, this.d.store, t)
  }

  estimatedDemand(t: Target): Demand {
    return estimatedDemand(this.d.catalog, t)
  }

  /** The executable for name: the backend's own command, an override, or the managed pin. */
  binary(life: Life, name: string, t: Target): Effect.Effect<string, RuntimeFailure> {
    const command = t.backend.launch?.command ?? ""
    if (command !== "") return Effect.succeed(command)
    const override = this.d.binaries[name] ?? ""
    if (override !== "") return Effect.succeed(override)
    // An ended switch says so, whether or not this platform has a pin.
    if (life.done) return Effect.fail(life.cause!)
    const pinned = name === "sd-server" && t.backend.runtime?.executable === "sd-server-cuda" ? "sd-server-cuda" : name
    return life
      .bound(ensureBinary(this.d.runtimesDir, pinned))
      .pipe(Effect.mapError((e) => life.cause ?? failure(errorText(e))))
  }

  /** The backend command for the target's adapter. */
  command(life: Life, t: Target, host: string, port: number): Effect.Effect<ServiceCommand, RuntimeFailure> {
    const d = this.d
    return serviceCommand(
      {
        modality: d.modality,
        spec: (x) => this.specFor(x),
        binary: (l, name, x) => this.binary(l, name, x),
        store: d.store,
        rootDir: d.rootDir,
        runtimesDir: d.runtimesDir,
        cacheDir: d.cacheDir,
        allowExperimental: () => d.config().allowExperimental,
        topology: () => d.memory.topology(),
        verify: d.verify ?? defaultVerify,
        acceleratorBytes: (x) => Effect.map(this.demand(x), (demand) => demand.acceleratorBytes)
      },
      life,
      t,
      host,
      port
    )
  }

  // ---- the backend -------------------------------------------------------------------------

  private readonly start = Effect.fnUntraced(
    { self: this },
    function* (life: Life, t: Target, demand: Demand): Effect.fn.Return<SvcBackend, RuntimeFailure, Spawner> {
      const d = this.d
      const failed = startFailed(d.modality, t.manual || t.imported ? t.backend.id : undefined)
      if (!runsHere(t.backend)) return yield* failed(`${t.backend.name} has no build for ${platformName()}`)
      const host = backendHost(d.host)
      const command = yield* Effect.result(this.command(life, t, host, d.port))
      if (Result.isFailure(command)) {
        if (command.failure instanceof LaunchError) return yield* Effect.fail(command.failure)
        return yield* failed(command.failure)
      }
      const { name, bin, dir, args, env, health, startupMs } = command.success
      const backend = yield* launch({
        runtime: d.modality,
        modelId: t.modelId,
        name,
        bin,
        args,
        cwd: dir,
        env,
        host,
        port: d.port,
        health,
        budgetMs: startupMs > 0 ? startupMs : d.startupMs,
        demand,
        memory: d.memory,
        root: d.rootDir,
        foreignListenerOK: t.backend.launch !== undefined,
        annotations: { backend_id: t.backend.id },
        life,
        failed
      })
      return { ...backend, target: t }
    }
  )

  /** Stops b once; see backend.stopBackend. */
  stopBackend(b: SvcBackend, reason: string): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.cur === b) this.cur = undefined
      return stopBackend(this.d.modality, b, reason)
    })
  }

  private watch(b: SvcBackend) {
    const d = this.d
    const spec = d.catalog.byId(b.modelId)
    const sha = spec === undefined || b.target.imported ? "" : (primary(spec)?.sha256 ?? "")
    return watchBackend({
      runtime: d.modality,
      backend: b,
      hooks: d.hooks,
      record:
        sha === "" || d.store === undefined
          ? undefined
          : { store: d.store, artifactSha256: sha, launchShape: () => mediaShape(b.target.backend.id) },
      vacate: () => {
        if (this.cur !== b) return false
        this.cur = undefined
        return true
      },
      exited: Effect.suspend(() =>
        Effect.logWarning(`The ${d.modality} backend exited; the next request starts it again.`).pipe(
          Effect.annotateLogs({
            event: "runtime.exited",
            runtime: d.modality,
            model_id: b.modelId,
            error: b.proc.exitErr()
          })
        )
      )
    })
  }

  // ---- questions ---------------------------------------------------------------------------

  /**
   * What a request for id would meet now, computed as a switch does, without installing. A memory
   * refusal comes before a missing install where the real path preflights from the catalog.
   * `missing` is the install a request would still need when memory admits it, or needs first (then
   * the preview is empty: memory was not asked).
   */
  readonly previewAdmission = Effect.fn("service.previewAdmission")(
    { self: this },
    function* (
      id: string,
      assumeInstalled: boolean
    ): Effect.fn.Return<
      { readonly preview: AdmissionPreview; readonly demand: Demand; readonly missing: RuntimeFailure | undefined },
      RuntimeFailure
    > {
      const d = this.d
      if (d.gate === undefined) return yield* noSelection()
      const a = yield* d.gate(id, false)
      const t = a.target
      let missing: RuntimeFailure | undefined
      if (a.missing !== undefined) {
        // The selected variant's files aren't here, and a preview doesn't fetch them: sized from the
        // variant's pinned file sizes.
        if (!(a.missing instanceof NotInstalledError) || t === undefined) return yield* Effect.fail(a.missing)
        if (!assumeInstalled) missing = a.missing
      }
      if (t === undefined) return yield* noSelection()
      const demand = yield* this.demand(t)
      const spec = d.catalog.byId(id)
      if (spec !== undefined && !t.imported && t.variant?.id === "default" && !assumeInstalled) {
        if (!(yield* installation(spec, d.modelsDir)).complete) missing = new NotInstalledError({ modelId: id })
      }
      if (missing !== undefined && !preflightsFromCatalog(d.modality, spec, t)) {
        return { preview: NO_PREVIEW, demand, missing }
      }
      let p = yield* d.memory.preview(demand, [d.modality, ...(d.recovery?.idleIds(d.modality) ?? [])])
      if (this.running() === id) p = { ...p, err: undefined } // already loaded: nothing to admit
      return { preview: p, demand, missing: p.err === undefined ? missing : undefined }
    }
  )

  /** Refuses a catalog model whose files are incomplete when installing is not allowed. */
  readonly installConsent = Effect.fn("service.installConsent")(
    { self: this },
    function* (modelId: string): Effect.fn.Return<void, NotInstalledError> {
      const spec = this.d.catalog.byId(modelId)
      if (spec === undefined || this.d.install !== undefined) return
      if (!(yield* installation(spec, this.d.modelsDir)).complete) return yield* new NotInstalledError({ modelId })
    }
  )

  /** The request count behind busy: a backend runs one at a time. */
  activity(): { readonly inFlight: number; readonly queued: number } {
    return { inFlight: this.busy && !this.switching ? 1 : 0, queued: this.queue.length }
  }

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

  /** The running backend's pid, 0 without one. */
  runningPid(): number {
    return this.cur?.proc.pid ?? 0
  }

  /** A start failed and nothing runs. */
  startFailed(): boolean {
    return this.failed
  }

  // ---- stopping ----------------------------------------------------------------------------

  /** Rejects queued work with reason and stops the backend, busy or not (memory critical). */
  readonly emergencyStop = Effect.fn("service.emergencyStop")({ self: this }, function* (reason: RuntimeFailure) {
    for (const w of this.queue.splice(0)) answer(w, reason)
    this.cancelSwitch?.cancel(reason)
    const b = this.cur
    if (b === undefined) return
    b.emergency = true
    yield* this.stopBackend(b, STOP_MEMORY)
  })

  /** Ends a load in flight and starts no other. */
  stopLoads(): void {
    this.stopping = true
    this.cancelSwitch?.cancel(unavailable())
    this.pump()
  }

  /** Stops the backend after in-flight switches and reloads finish. */
  readonly close = Effect.fn("service.close")({ self: this }, function* () {
    this.closed = true
    for (const w of this.queue.splice(0)) answer(w, unavailable())
    this.cancelSwitch?.cancel(unavailable())
    this.life.cancel(unavailable())
    yield* this.fibers.reloads.await
    yield* this.fibers.switches.await
    if (this.cur !== undefined) yield* this.stopBackend(this.cur, STOP_SHUTDOWN)
    yield* this.fibers.watches.await
  })

  // ---- unload ------------------------------------------------------------------------------

  /** Drains and stops the service's model; see LLM.unload. In flight is 0 or 1. */
  readonly unload = Effect.fn("service.unload")({ self: this }, function* (modelId: string, waitMs: number) {
    return yield* this.unloads.drain<SvcBackend>({
      modelId,
      waitMs,
      resident: () => this.cur,
      switching: () => this.switching,
      inFlight: () => (this.busy ? 1 : 0),
      claimed: () => this.claimed,
      refuseQueued: () => {
        for (const w of [...this.queue]) if (w.model === modelId && !w.done) this.fail(w, new UnloadingError())
      },
      stop: (b) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            this.claimed = true
            return b.res.bytes()
          }),
          (freed) => Effect.as(this.stopBackend(b, STOP_UNLOAD), freed),
          () => Effect.sync(() => (this.claimed = false))
        )
    })
  })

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
    return b === undefined ? Effect.void : this.stopBackend(b, STOP_MEMORY)
  }

  unclaim(): void {
    if (this.claimed) {
      this.claimed = false
      this.pump()
    }
  }
}
