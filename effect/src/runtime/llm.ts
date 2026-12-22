// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The LLM manager: the one llama-server (or chosen backend) the gateway runs, a FIFO queue in front
 * of it, and switching between models. A switch checks admission before it stops the current model,
 * waits for that memory to come back and restores the previous model if the new one fails.
 *
 * State changes are synchronous code, so each is atomic without a lock. Work that outlives a request
 * (switch, watch, probe) runs in fibers that close waits for.
 */
import { Effect, Result, type Scope } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { existsSync } from "node:fs"
import { basename, join } from "node:path"
import type { Catalog } from "../catalog/catalog.ts"
import { installation } from "../catalog/download.ts"
import { isDecision, isEmbedding, name as specName, primary, type Spec } from "../catalog/spec.ts"
import { AdmissionError } from "../memory/admission.ts"
import type { AdmissionPreview, Controller } from "../memory/controller.ts"
import { type Demand, GIB, launchShape } from "../memory/estimate.ts"
import type { GPUPool } from "../memory/gpupool.ts"
import { footprint } from "../memory/host.ts"
import { type Device, DISCRETE, PlacementError, type Request as PlacementRequest } from "../placement/placement.ts"
import { errorText } from "../shared/errors.ts"
import { type Config, defaultLlmList } from "../store/config.ts"
import type { Store } from "../store/handle.ts"
import { type Backend, type Hooks, launch, settle, startFailed, stopBackend, watchBackend } from "./backend.ts"
import { probeLlamaServer } from "./capabilities.ts"
import { DefaultChooser, type DefaultChoice, NOT_INSTALLED } from "./defaultModel.ts"
import {
  failure,
  ModelNotFoundError,
  NotInstalledError,
  QueueFullError,
  type RuntimeFailure,
  unavailable,
  UnloadingError
} from "./errors.ts"
import { logAdmissionRejected, logRolledBack, STOP_MEMORY, STOP_SHUTDOWN, STOP_SWITCH, STOP_UNLOAD } from "./events.ts"
import { type Fibers, scopedRuntime } from "./fibers.ts"
import { Life } from "./life.ts"
import { llmCommand } from "./llmCommand.ts"
import { applyPlacement, verifyPlacement } from "./llmPlacement.ts"
import { LlmPlanner } from "./llmPlan.ts"
import type { LLMPlan } from "./plan.ts"
import { DEFAULT_STARTUP_BUDGET_MS, LARGE_STARTUP_BUDGET_MS } from "./process.ts"
import type { IdlePeer, IdleRecovery } from "./recovery.ts"
import { type Gate, type Target, targetTask } from "./target.ts"
import { UnloadGate } from "./unload.ts"
import { answer, newQueued, type Queued, removeQueued, waitQueued } from "./waitqueue.ts"

export type { Hooks } from "./backend.ts"
export type { DefaultChoice } from "./defaultModel.ts"

export const LARGE_STARTUP_WEIGHTS = 10 * GIB
const DEFAULT_QUEUE_CAPACITY = 16
const DEFAULT_QUEUE_TIMEOUT_MS = 60_000
const FOOTPRINT_TIMEOUT_MS = 3000

type Spawner = ChildProcessSpawner.ChildProcessSpawner

/** Where a load's placement inputs come from. */
export interface PlacementSource {
  /** The stored choice for a model on this device. */
  request(modelId: string): Effect.Effect<PlacementRequest>
  /** This machine and the target backend now. */
  device(t: Target | undefined): Effect.Effect<Device>
}

/** The store reads admission and placement need. */
export type StoreReads = Pick<Store, "observedPeaks" | "placement">

export interface LLMDeps {
  root: string
  modelsDir: string
  runtimesDir: string
  store: Store | undefined
  /** Store reads for a gateway whose database is `query_only`, which has no `store`. */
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
  /** Overrides managed resolution (tests use a fake backend). */
  binary: string
  /** Runs before a switch computes admission. */
  beforeSwitch?: Effect.Effect<void> | undefined
  /** Downloads a missing model (serve --install-missing); without it, NotInstalledError. */
  install?: ((modelId: string) => Effect.Effect<void, RuntimeFailure>) | undefined
  /** Resolves the backend selection; without it every model runs on the managed llama-server. */
  gate?: Gate | undefined
  /** Persists modelId as the active model of kind after a switch to it. */
  activate?: ((kind: string, modelId: string) => Effect.Effect<void>) | undefined
  /** Identifies a model's backend selection; a changed key restarts it on its next request. */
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
  queueCapacity: DEFAULT_QUEUE_CAPACITY,
  queueTimeoutMs: DEFAULT_QUEUE_TIMEOUT_MS,
  binary: "",
  hooks: {},
  ...d
})

interface LlmBackend extends Backend {
  readonly spec: Spec | undefined
  readonly target: Target | undefined
  readonly demand: Demand
  readonly plan: LLMPlan
}

/** An admitted request. Release it when the response body completes. */
export class Lease {
  private released = false
  /** How long the request waited, excluding its own model's activation. */
  waitedMs = 0

  constructor(
    private readonly m: LLM,
    private readonly b: Backend,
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

  /** Whether the lease's runtime was stopped because memory turned critical. */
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

/** The active model plus the selected ones, in order. */
export const configuredIds = (cfg: Config, kind: string): Array<string> =>
  [...new Set([cfg.active[kind] ?? "", ...(cfg.selected[kind] ?? [])])].filter((id) => id !== "")

const padDemand = (d: Demand, margin: number): Demand => {
  const pad = Math.max(margin, Math.trunc(d.unifiedBytes / 10))
  return {
    ...d,
    unifiedBytes: d.unifiedBytes + pad,
    hostBytes: d.hostBytes + pad,
    acceleratorBytes: d.acceleratorBytes + pad
  }
}

export class LLM implements IdlePeer {
  /** @internal */ active = 0
  private readonly queue: Array<Waiter> = []
  private cur: LlmBackend | undefined
  private starting = false
  private cancelSwitch: Life | undefined
  private stopping = false
  private closed = false
  private failed = false
  private claimed = false
  private readonly unloads = new UnloadGate(() => this.pump())
  private readonly planner: LlmPlanner
  private readonly chooser = new DefaultChooser({
    fits: (id, margin) => this.fitsNow(id, margin),
    busy: () => this.busy(),
    modelName: (id) => {
      const s = this.d.catalog.byId(id)
      return s === undefined ? id : specName(s)
    }
  })

  private constructor(
    readonly d: LLMDeps,
    private cfg: Config,
    private readonly fibers: Readonly<Record<"switches" | "watches" | "probes", Fibers>>
  ) {
    if (d.queueCapacity <= 0) d.queueCapacity = DEFAULT_QUEUE_CAPACITY
    if (d.queueTimeoutMs <= 0) d.queueTimeoutMs = DEFAULT_QUEUE_TIMEOUT_MS
    this.planner = new LlmPlanner(d, {
      config: () => this.cfg,
      device: (t) => (d.placement === undefined ? Effect.undefined : d.placement.device(t))
    })
  }

  static make(d: LLMDeps, cfg: Config): Effect.Effect<LLM, never, Spawner> {
    return scopedRuntime(["switches", "watches", "probes"], (fibers) => new LLM(d, cfg, fibers))
  }

  config(): Config {
    return this.cfg
  }

  /** Replaces the configuration after the active model changed. */
  setConfig(cfg: Config): void {
    this.cfg = cfg
  }

  /** Sets the clock the default chooser reads (tests). */
  setClock(now: () => number): void {
    this.chooser.now = now
  }

  // ---- resolution and planning -------------------------------------------------------------

  /** Maps a requested model ("" = the default) to a configured id, with its catalog entry. */
  readonly resolve = Effect.fn("llm.resolve")({ self: this }, function* (model: string) {
    const id = model === "" ? (yield* this.defaultModel(true)).modelId : model
    if (!configuredIds(this.cfg, "llm").includes(id)) {
      // Imported models run without being configured.
      const { target } = yield* this.target(new Life(), id, false)
      if (target === undefined || !target.imported || targetTask(target) === "") return yield* new ModelNotFoundError()
    }
    return { modelId: id, spec: this.d.catalog.byId(id) }
  })

  /**
   * Resolves the model through the gate. A launch passes its own life, which a download the gate
   * starts ends with, and `install`; a question downloads nothing.
   */
  private target(life: Life, modelId: string, install: boolean) {
    type Answer = { readonly target: Target | undefined; readonly err: RuntimeFailure | undefined }
    const gate = this.d.gate
    if (gate === undefined) return Effect.succeed<Answer>({ target: undefined, err: undefined })
    return life.bound(gate(modelId, install)).pipe(
      Effect.map((a): Answer => ({ target: a.target, err: a.missing })),
      Effect.catch((err: RuntimeFailure) => Effect.succeed<Answer>({ target: undefined, err }))
    )
  }

  /** The launch plan for a model, without starting anything. */
  plan(modelId: string): Effect.Effect<LLMPlan, RuntimeFailure> {
    return Effect.flatMap(this.target(new Life(), modelId, false), (t) => this.planner.plan(modelId, t.target))
  }

  admissionDemand(spec: Spec | undefined, plan: LLMPlan): Effect.Effect<Demand> {
    return this.planner.admissionDemand(spec, plan)
  }

  // ---- state -------------------------------------------------------------------------------

  /** The resident model and its plan, if any, and the requests in flight. */
  running(): { readonly modelId: string; readonly plan: LLMPlan | undefined; readonly active: number } {
    return { modelId: this.cur?.modelId ?? "", plan: this.cur?.plan, active: this.active }
  }

  /** The running backend's pid, 0 without one. */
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
    let state = "idle"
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

  /** Whether modelId is being started now; a placement change is refused then. */
  loading(modelId: string): boolean {
    return this.starting && this.queue.length > 0 && this.queue[0]!.model === modelId
  }

  /** The running backend's memory footprint (macOS). */
  footprint(): Effect.Effect<number | undefined, never, Spawner> {
    const b = this.cur
    if (b === undefined) return Effect.succeed(undefined)
    return footprint(b.proc.pid).pipe(
      Effect.timeoutOrElse({ duration: FOOTPRINT_TIMEOUT_MS, orElse: () => Effect.succeed(undefined) })
    )
  }

  // ---- the queue ---------------------------------------------------------------------------

  /**
   * Waits in the FIFO queue until the model is running and a slot is free. The queue deadline covers
   * waiting and model transitions, not the backend start this request itself triggers.
   */
  readonly acquire = Effect.fn("llm.acquire")({ self: this }, function* (modelId: string): Effect.fn.Return<
    Lease,
    RuntimeFailure
  > {
    const start = Date.now()
    const key = yield* this.d.selectionKey?.(modelId) ?? Effect.succeed("")
    if (this.closed) return yield* unavailable()
    if (this.unloads.model === modelId) return yield* new UnloadingError()
    if (this.queue.length >= this.d.queueCapacity) return yield* new QueueFullError()
    const w = newQueued<Lease, RuntimeFailure>(modelId, key)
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

  private grant(w: Waiter, b: LlmBackend): void {
    this.queue.shift()
    this.active++
    if (w.dispatched === 0) w.dispatched = Date.now()
    const { slots } = b.plan.parallel
    w.lease = new Lease(this, b, b.baseUrl, b.modelId, b.plan, b.spec, this.active, slots, this.queue.length)
    answer(w, undefined)
  }

  private fail(w: Waiter, err: RuntimeFailure): void {
    removeQueued(this.queue, w)
    answer(w, err)
  }

  /** Dispatches from the head of the queue. Later requests never bypass a switch the head waits for. */
  pump(): void {
    while (this.queue.length > 0 && !this.starting && !this.claimed && !this.closed && this.unloads.model === "") {
      const head = this.queue[0]!
      if (this.cur !== undefined && this.cur.modelId === head.model && this.cur.key === head.key) {
        if (this.active >= this.cur.plan.parallel.slots) return
        this.grant(head, this.cur)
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
      this.fibers.switches.fork(this.switchTo(life, head.model, head.key))
      return
    }
  }

  // ---- switching ---------------------------------------------------------------------------

  private readonly switchTo = Effect.fn("llm.switch")(
    { self: this },
    function* (life: Life, modelId: string, key: string) {
      const attempt = this.attemptSwitch(life, modelId, key)
      const err: RuntimeFailure | undefined = yield* (
        this.d.recovery === undefined
          ? Effect.map(attempt, ([, e]) => e)
          : this.d.recovery.retryAfterRecovery(life, "llm", attempt)
      ).pipe(Effect.catchDefect((defect) => Effect.succeed(failure(errorText(defect)))))
      this.starting = false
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

  private readonly doSwitch = Effect.fnUntraced(
    { self: this },
    function* (
      life: Life,
      modelId: string,
      key: string,
      attempted: { demand: Demand }
    ): Effect.fn.Return<void, RuntimeFailure, Spawner> {
      if (this.d.beforeSwitch !== undefined) yield* this.d.beforeSwitch
      // A catalog model's install check (and its consent error) comes first, then the selection: an
      // unavailable backend fails before the current model is stopped.
      const cataloged = this.d.catalog.byId(modelId) !== undefined
      if (cataloged) yield* this.ensureInstalled(life, modelId)
      const { target: t, err } = yield* this.target(life, modelId, true)
      if (err !== undefined) return yield* Effect.fail(err)
      if (t === undefined && !cataloged) yield* this.ensureInstalled(life, modelId)
      const plan = yield* this.planner.plan(modelId, t)
      // Resolved once per load and kept with it: it does not follow free VRAM.
      yield* this.place(modelId, plan, t)
      attempted.demand = yield* this.planner.demandFor(modelId, plan, t)
      const demand = attempted.demand
      const prev = this.cur
      if (prev !== undefined) yield* this.stopForSwitch(life, prev, modelId, demand)
      if (life.done) return yield* Effect.fail(life.cause!)
      const spec = this.planner.specFor(modelId, t)
      const started = yield* Effect.result(this.startBackend(life, modelId, spec, plan, demand, t))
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
          yield* this.restore(life, prev)
        }
        return yield* Effect.fail(started.failure)
      }
      const b = started.success
      b.key = key
      yield* this.makeCurrent(life, b)
      // Only a chat model becomes the active LLM: a decision or embedding request must not make the
      // next default a model that rejects chat.
      if (this.d.activate !== undefined && t?.imported !== true && this.isChat(modelId)) {
        yield* this.d.activate("llm", modelId)
      }
    }
  )

  /**
   * Preflights admission as if the current model were stopped, so a switch that cannot fit never
   * stops it; then stops it and waits for its memory. If that never comes back, it is restored.
   */
  private readonly stopForSwitch = Effect.fnUntraced(
    { self: this },
    function* (
      life: Life,
      prev: LlmBackend,
      modelId: string,
      demand: Demand
    ): Effect.fn.Return<void, RuntimeFailure, Spawner> {
      const switching = prev.modelId !== modelId
      const pre = yield* Effect.result(this.d.memory.checkAdmission(demand, ["llm"]))
      if (Result.isFailure(pre)) {
        yield* logAdmissionRejected(
          "llm",
          pre.failure,
          switching
            ? [
                ["stage", "switch-preflight"],
                ["from_model", prev.modelId],
                ["to_model", modelId]
              ]
            : []
        )
        return yield* Effect.fail(pre.failure)
      }
      yield* this.stopBackend(prev, STOP_SWITCH)
      if (!switching || life.done) return
      const settled = yield* Effect.result(life.bound(settle(this.d.memory, demand, this.d.hooks)))
      if (Result.isSuccess(settled)) return
      if (life.done) return yield* Effect.fail(life.cause!) // ended on purpose: nothing is restored
      if (settled.failure instanceof AdmissionError) {
        yield* logRolledBack("llm", prev.modelId, modelId, true, settled.failure)
      }
      yield* this.restore(life, prev)
      return yield* Effect.fail(settled.failure)
    }
  )

  /** Makes a started backend current, unless its switch was ended meanwhile. */
  private readonly makeCurrent = Effect.fnUntraced(
    { self: this },
    function* (life: Life, b: LlmBackend): Effect.fn.Return<void, RuntimeFailure, Spawner> {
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
      const llama = b.target === undefined || b.target.backend.adapter === "llama-server/v1"
      if (b.spec !== undefined && this.d.store !== undefined && llama) {
        this.fibers.probes.fork(probe(this.d.store, b, b.spec))
      }
    }
  )

  /** Checks the model's files (sizes, no hashing) before the current model is touched, installing them when allowed. */
  private readonly ensureInstalled = Effect.fnUntraced(
    { self: this },
    function* (life: Life, modelId: string): Effect.fn.Return<void, RuntimeFailure> {
      const { catalog, modelsDir, install } = this.d
      const spec = catalog.byId(modelId)
      const installed =
        spec !== undefined
          ? (yield* installation(spec, modelsDir)).complete
          : existsSync(join(modelsDir, `${modelId}.bin`)) || existsSync(join(modelsDir, `${modelId}.gguf`))
      if (installed) return
      if (install === undefined) return yield* new NotInstalledError({ modelId })
      yield* life.bound(install(modelId))
    }
  )

  /** Starts the previous model again after a switch failed. */
  private readonly restore = Effect.fnUntraced({ self: this }, function* (life: Life, prev: LlmBackend) {
    if (life.done) return // a backend started now would be stopped at once
    const restored = yield* Effect.result(
      this.startBackend(life, prev.modelId, prev.spec, prev.plan, prev.demand, prev.target)
    )
    if (Result.isFailure(restored)) return
    restored.success.key = prev.key
    yield* Effect.ignore(this.makeCurrent(life, restored.success)) // its only refusal is an ended switch
  })

  // ---- the backend -------------------------------------------------------------------------

  private readonly startBackend = Effect.fnUntraced(
    { self: this },
    function* (
      life: Life,
      modelId: string,
      spec: Spec | undefined,
      plan: LLMPlan,
      demand: Demand,
      t: Target | undefined
    ): Effect.fn.Return<LlmBackend, RuntimeFailure, Spawner> {
      const own = t !== undefined && (t.manual || t.imported) ? t.backend.id : undefined
      const failed = startFailed("llm", own)
      if (!existsSync(plan.modelPath)) return yield* failed(`model file ${basename(plan.modelPath)} is not installed`)
      const command = yield* Effect.result(llmCommand(this.d, life, plan, t))
      if (Result.isFailure(command)) return yield* failed(command.failure)
      const { name, bin, args, health } = command.success
      const backend = yield* launch({
        runtime: "llm",
        modelId,
        name,
        bin,
        args,
        host: plan.host,
        port: plan.port,
        health,
        budgetMs: plan.artifactBytes >= LARGE_STARTUP_WEIGHTS ? LARGE_STARTUP_BUDGET_MS : DEFAULT_STARTUP_BUDGET_MS,
        demand,
        memory: this.d.memory,
        root: this.d.root,
        foreignListenerOK: t?.backend.launch !== undefined,
        annotations: { ctx_size: plan.ctxSize, slots: plan.parallel.slots },
        life,
        failed,
        admit: this.admitGpu(modelId, plan, name),
        verify: (proc) => verifyPlacement(proc, plan)
      })
      return { ...backend, spec, target: t, demand, plan }
    }
  )

  /** A discrete placement also reserves its GPU bytes on gpu:0 while it loads. */
  private admitGpu(modelId: string, plan: LLMPlan, name: string): Effect.Effect<void, RuntimeFailure, Scope.Scope> {
    const pool = this.d.gpuPool
    const p = plan.placement
    if (pool === undefined || p === undefined || p.platform !== DISCRETE || p.gpuLayers <= 0) return Effect.void
    return Effect.asVoid(
      Effect.acquireRelease(
        pool.admit("llm", p.gpuBytes).pipe(
          Effect.tapError((e) =>
            logAdmissionRejected(
              "llm",
              e,
              [
                ["model_id", modelId],
                ["placement_mode", p.mode]
              ],
              name
            )
          )
        ),
        (reservation) => Effect.sync(() => reservation.release())
      )
    )
  }

  private stopBackend(b: LlmBackend, reason: string): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.cur === b) this.cur = undefined
      return stopBackend("llm", b, reason)
    })
  }

  private watch(b: LlmBackend) {
    const sha = b.spec === undefined ? "" : (primary(b.spec)?.sha256 ?? "")
    const store = this.d.store
    return watchBackend({
      runtime: "llm",
      backend: b,
      hooks: this.d.hooks,
      record:
        sha === "" || store === undefined
          ? undefined
          : { store, artifactSha256: sha, launchShape: () => launchShape(b.plan.launch) },
      vacate: () => {
        if (this.cur !== b) return false
        this.cur = undefined
        return true
      },
      exited: Effect.suspend(() =>
        Effect.logError("llama-server exited unexpectedly.").pipe(
          Effect.annotateLogs({
            event: "runtime.exited",
            runtime: "llm",
            model_id: b.modelId,
            error: b.proc.exitErr()
          })
        )
      ),
      after: () => this.pump()
    })
  }

  // ---- stopping ----------------------------------------------------------------------------

  /** Stops the runtime and rejects queued work (memory critical). */
  readonly emergencyStop = Effect.fn("llm.emergencyStop")({ self: this }, function* (reason: RuntimeFailure) {
    const b = this.cur
    if (b !== undefined) b.emergency = true
    while (this.queue.length > 0) this.fail(this.queue[0]!, reason)
    this.cancelSwitch?.cancel(reason)
    if (b !== undefined) yield* this.stopBackend(b, STOP_MEMORY)
    yield* this.fibers.probes.await
  })

  /**
   * Ends a load in flight and starts no other. A model already loaded goes on serving what it holds
   * until close.
   */
  stopLoads(): void {
    this.stopping = true
    this.cancelSwitch?.cancel(unavailable())
    this.pump()
  }

  /** Rejects queued work and stops the runtime, after a switch in flight has finished. */
  readonly close = Effect.fn("llm.close")({ self: this }, function* () {
    this.closed = true
    while (this.queue.length > 0) this.fail(this.queue[0]!, unavailable())
    this.cancelSwitch?.cancel(unavailable())
    // A switch in flight finishes (and sees closed) before the backend stops, and probes finish
    // before the store they write to is closed.
    yield* this.fibers.switches.await
    if (this.cur !== undefined) yield* this.stopBackend(this.cur, STOP_SHUTDOWN)
    yield* this.fibers.watches.await
    yield* this.fibers.probes.await
  })

  // ---- unload ------------------------------------------------------------------------------

  /**
   * Drains modelId and stops it, waiting up to waitMs for in-flight requests (0: refuse at once if
   * any). Queued requests for the model that have not started are refused, as are new ones until the
   * drain ends. Returns the reserved bytes it freed.
   */
  readonly unload = Effect.fn("llm.unload")({ self: this }, function* (modelId: string, waitMs: number) {
    return yield* this.unloads.drain<LlmBackend>({
      modelId,
      waitMs,
      resident: () => this.cur,
      switching: () => this.starting,
      inFlight: () => this.active,
      claimed: () => this.claimed,
      refuseQueued: () => {
        for (const w of [...this.queue]) {
          if (w.model === modelId && !w.dispatching) this.fail(w, new UnloadingError())
        }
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
    return "llm"
  }

  idle(): boolean {
    return this.cur !== undefined && !this.claimed && !this.closed && !this.busy()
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

  setPlacementSource(p: PlacementSource | undefined): void {
    this.d.placement = p
  }

  private place(modelId: string, plan: LLMPlan, t: Target | undefined): Effect.Effect<void, PlacementError> {
    const source = this.d.placement
    if (source === undefined) return Effect.void
    return Effect.flatMap(source.request(modelId), (request) => this.placeWith(modelId, plan, t, request))
  }

  private placeWith(
    modelId: string,
    plan: LLMPlan,
    t: Target | undefined,
    request: PlacementRequest
  ): Effect.Effect<void, PlacementError> {
    const source = this.d.placement
    if (source === undefined) return Effect.void
    return applyPlacement({
      modelId,
      plan,
      request,
      spec: this.planner.specFor(modelId, t),
      device: source.device(t),
      admittedBytes: Effect.map(this.planner.demandFor(modelId, plan, t), (d) => this.d.memory.projected(d))
    })
  }

  /** The placement the running model was loaded with. */
  loadedPlacement(modelId: string): LLMPlan | undefined {
    return this.cur?.modelId === modelId ? this.cur.plan : undefined
  }

  /** What the next load would do under req, without loading anything. */
  readonly previewPlacement = Effect.fn("llm.previewPlacement")(
    { self: this },
    function* (modelId: string, req: PlacementRequest): Effect.fn.Return<LLMPlan, RuntimeFailure> {
      if (this.d.placement === undefined) return yield* failure("placement planning is not available")
      const { target } = yield* this.target(new Life(), modelId, false)
      const plan = yield* this.planner.plan(modelId, target)
      yield* this.placeWith(modelId, plan, target, req)
      return plan
    }
  )

  /** What the model's next load would count against this computer's memory; undefined when unknown. */
  readonly nextLoadBytes = Effect.fn("llm.nextLoadBytes")({ self: this }, function* (modelId: string) {
    const { target } = yield* this.target(new Life(), modelId, false)
    const plan = yield* Effect.result(this.planner.plan(modelId, target))
    if (Result.isFailure(plan)) return undefined
    yield* Effect.ignore(this.place(modelId, plan.success, target)) // a refusal still leaves a figure
    return this.d.memory.projected(yield* this.planner.demandFor(modelId, plan.success, target))
  })

  // ---- the default chat model --------------------------------------------------------------

  /** The effective default chat model; see DefaultChooser. */
  defaultModel(decision: boolean): Effect.Effect<DefaultChoice> {
    return Effect.suspend(() => {
      const list = defaultLlmList(this.cfg)
      if (list.length >= 2) return this.chooser.choose(list, decision)
      const id = this.chatDefault(this.cfg.active["llm"] ?? "", this.cfg.selected["llm"] ?? [])
      return Effect.succeed({ modelId: id, preferred: id, reason: "" })
    })
  }

  private admissionIds(): Array<string> {
    return ["llm", ...(this.d.recovery?.idleIds("llm") ?? [])]
  }

  /**
   * Why a switch to id would be refused now with margin bytes to spare, or undefined. Starts and
   * stops nothing.
   */
  fitsNow(id: string, margin: number): Effect.Effect<unknown> {
    const running = this.cur?.modelId === id
    if (running && margin === 0) return Effect.undefined
    return this.switchDemand(id, running, false).pipe(
      Effect.flatMap((demand) =>
        this.d.memory.checkAdmission(margin > 0 ? padDemand(demand, margin) : demand, this.admissionIds())
      ),
      Effect.match({ onFailure: (e): unknown => e, onSuccess: () => undefined })
    )
  }

  /** The demand a switch to id would be admitted with, installing nothing. */
  private readonly switchDemand = Effect.fnUntraced(
    { self: this },
    function* (
      id: string,
      running: boolean,
      assumeInstalled: boolean
    ): Effect.fn.Return<Demand, RuntimeFailure | typeof NOT_INSTALLED> {
      const needsFiles = !running && !assumeInstalled
      const { target: t, err } = yield* this.target(new Life(), id, false)
      // NotInstalledError: the selected variant's files aren't here, and a question doesn't fetch them.
      if (err !== undefined) {
        if (!(err instanceof NotInstalledError)) return yield* Effect.fail(err)
        if (needsFiles) return yield* Effect.fail(NOT_INSTALLED)
      }
      const spec = this.planner.specFor(id, t)
      if (spec !== undefined && needsFiles && !(yield* installation(spec, this.d.modelsDir)).complete) {
        return yield* Effect.fail(NOT_INSTALLED)
      }
      const plan = yield* this.planner.plan(id, t)
      return yield* this.planner.demandFor(id, plan, t)
    }
  )

  /**
   * What a request for id would meet now: the demand a switch would use, crediting this runtime and
   * every idle one recovery could stop. assumeInstalled answers the memory question alone.
   */
  readonly previewAdmission = Effect.fn("llm.previewAdmission")(
    { self: this },
    function* (
      id: string,
      assumeInstalled: boolean
    ): Effect.fn.Return<{ readonly preview: AdmissionPreview; readonly demand: Demand }, RuntimeFailure> {
      const running = this.cur?.modelId === id
      const demand = yield* this.switchDemand(id, running, assumeInstalled).pipe(
        Effect.mapError((e) => (e === NOT_INSTALLED ? new NotInstalledError({ modelId: id }) : e))
      )
      const preview = yield* this.d.memory.preview(demand, this.admissionIds())
      return { preview: running ? { ...preview, err: undefined } : preview, demand }
    }
  )

  /** A chat-capable LLM, not a decision or embedding model. Imported models count as chat. */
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

/** Records what a healthy llama-server says it supports. A failure only costs the report. */
const probe = (store: Store, b: Backend, spec: Spec) =>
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
