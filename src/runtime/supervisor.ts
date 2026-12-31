// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The lifecycle of a runtime: one resident backend with a FIFO queue in front of it. It starts the
 * model a request names, switches models, notices a crash, and stops the backend for an unload, for
 * memory or for a shutdown. What differs between chat and media is a RuntimeKind.
 *
 * State changes are synchronous code, so each is atomic without a lock. Work that outlives a request
 * runs in fibers that close waits for.
 */
import { Context, Deferred, Effect, Exit, Fiber, Metric, Option, Result } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import type { Catalog } from "../catalog/catalog.ts"
import { installation } from "../catalog/download.ts"
import { AdmissionError } from "../memory/admission.ts"
import type { Controller } from "../memory/controller.ts"
import type { GPUMemory } from "../memory/specs.ts"
import type { Demand } from "../memory/estimate.ts"
import * as Metrics from "../obs/Metrics.ts"
import { RunSpan } from "../otlp/trace.ts"
import { errorText } from "../shared/errors.ts"
import type { Store } from "../store/handle.ts"
import {
  type Backend,
  type Hooks,
  launch,
  type LaunchCommand,
  settle,
  startFailed,
  stopBackend,
  watchBackend
} from "./backend.ts"
import {
  BusyError,
  failure,
  LaunchError,
  NotInstalledError,
  NotLoadedError,
  QueueFullError,
  QueueTimeoutError,
  type RuntimeFailure,
  UnavailableError,
  unavailable,
  UnloadingError
} from "./errors.ts"
import {
  logAdmissionRejected,
  logReloadFailed,
  logRolledBack,
  logSwitchRollback,
  STOP_CANCEL,
  STOP_MEMORY,
  STOP_SHUTDOWN,
  STOP_SWITCH,
  STOP_UNLOAD
} from "./events.ts"
import type { Endpoint } from "./access.ts"
import { type Fibers, scopedRuntime } from "./fibers.ts"
import { Life } from "./life.ts"
import type { Attempt, IdlePeer, IdleRecovery } from "./recovery.ts"
import type { Gate, Target } from "./target.ts"
import { answer, newQueued, type Queued, removeQueued, timeWait, waitQueued } from "./waitqueue.ts"

type Spawner = ChildProcessSpawner.ChildProcessSpawner

const DEFAULT_QUEUE_CAPACITY = 16
const DEFAULT_QUEUE_TIMEOUT_MS = 60_000
const UNLOAD_POLL_MS = 20
/** How long a backend whose connection broke is watched for its exit before it serves again. */
const EXIT_NOTICE_MS = 2_000
/** How long a loaded model must have been left alone before LocalBase does work of its own on it. */
const SPARE_AFTER_MS = 20_000
const SPARE_POLL_MS = 1000
/** How soon that work ends once another runtime is busy. A request to this one ends it at once. */
const OTHERS_POLL_MS = 100

export interface RuntimeDeps {
  catalog: Catalog
  store: Store | undefined
  memory: Controller
  /** Catalog models of this runtime. */
  modelsDir: string
  runtimesDir: string
  /** 0 is the default. */
  queueCapacity: number
  /** 0 is the default. */
  queueTimeoutMs: number
  /** Resolves a model's backend selection. */
  gate?: Gate | undefined
  /** Identifies a model's backend selection; a changed key restarts it on its next request. */
  selectionKey?: ((modelId: string) => Effect.Effect<string>) | undefined
  /** Downloads a missing model (serve --install-missing); without it, NotInstalledError. */
  install?: ((modelId: string) => Effect.Effect<void, RuntimeFailure>) | undefined
  /** Persists modelId as the active model of kind. */
  activate?: ((kind: string, modelId: string) => Effect.Effect<void>) | undefined
  /** Stops idle runtimes of other modalities when a model is refused for memory. */
  recovery?: IdleRecovery | undefined
  /** The NVIDIA GPUs here; without it, none. */
  gpus?: Effect.Effect<ReadonlyArray<GPUMemory>> | undefined
  /** How long a model must have been left alone before SpareTime runs anything; undefined is 20 s. */
  spareAfterMs?: number | undefined
  hooks: Hooks
}

/**
 * Runs work that no request asked for on a loaded model, once nobody has used LocalBase for a while. A request
 * ends it at once, without waiting for it, and the answer is then None. It is no request, so the model doesn't
 * look busy. "stopped" means the model is gone.
 */
export type SpareTime = <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<Option.Option<A> | "stopped", E>

export const gpus = (d: Pick<RuntimeDeps, "gpus">) => d.gpus ?? Effect.succeed([])

/** What a kind keeps with a loaded model. */
export interface LoadDetails {
  /** undefined: the managed default backend. */
  readonly target: Target | undefined
}

export interface Load<D extends LoadDetails> {
  readonly modelId: string
  readonly demand: Demand
  readonly details: D
}

/** A started backend and the load that started it. */
export interface Resident<D extends LoadDetails> extends Backend {
  /** The backend selection it was started with or kept for; a different one restarts it. */
  key: string
  readonly load: Load<D>
  /** Requests it has been given to. */
  served: number
  /** A call to it broke off, and it is not known yet whether it is ending. */
  suspect: boolean
  /** What runs beside it, until a moment after it stops. */
  readyWork?: Fiber.Fiber<unknown, unknown> | undefined
}

/** Log attributes that place a memory refusal in a switch. */
export type RefusalContext = ReadonlyArray<readonly [string, unknown]>

/** The context of a switch's preflight; none when the model only starts again. */
export const switchPreflight = (from: string, to: string): RefusalContext =>
  from === to
    ? []
    : [
        ["stage", "switch-preflight"],
        ["from_model", from],
        ["to_model", to]
      ]

/** A load resolved before the current model is touched, and what its switch does besides. */
export interface PreparedLoad<D extends LoadDetails> {
  readonly demand: Demand
  readonly details: D
  /** The model a switch goes back to when its memory never comes free; "" when there is none. */
  readonly replaces: string
  /**
   * Checks that the load fits as if the current model were stopped, before it is, and logs a refusal
   * with this context. Without it only the launch itself is admitted.
   */
  readonly preflight: RefusalContext | undefined
  /** Runs once the load is known to fit; a failure leaves the current model running. */
  readonly beforeStop: Effect.Effect<void, RuntimeFailure>
  readonly afterStart: Effect.Effect<void>
  /** The current model serves the request as it is, so nothing is stopped or started. */
  readonly keepsCurrent?: boolean | undefined
}

/** How the replaced model comes back when a switch fails. */
export type Restore =
  /** The backend that was stopped is started again as part of the switch. */
  | { readonly when: "at-once" }
  /**
   * A new model that fails to start stays selected. One whose memory never came free is undone, and
   * the replaced model loads in the background once it fits.
   */
  | {
      readonly when: "memory-returns"
      /** False when the configuration has moved on: the switch then goes ahead. */
      readonly reactivate: (replaced: string, requested: string) => Effect.Effect<boolean>
      readonly demand: (life: Life, modelId: string) => Effect.Effect<Demand, RuntimeFailure>
      readonly isActive: (modelId: string) => boolean
    }

/** What makes a runtime chat or media. */
export interface RuntimeKind<D extends LoadDetails> {
  /** llm | stt | tts | image | video; also its memory reservation and the area of its spans. */
  readonly runtime: string
  /** Where its processes are recorded. */
  readonly rootDir: string
  readonly selectionKey: (modelId: string) => Effect.Effect<string>
  /** How many requests a loaded model serves at once. */
  readonly slots: (details: D) => number
  readonly prepare: (
    life: Life,
    modelId: string,
    current: () => Resident<D> | undefined,
    key: string
  ) => Effect.Effect<PreparedLoad<D>, RuntimeFailure>
  readonly command: (life: Life, load: Load<D>) => Effect.Effect<LaunchCommand, RuntimeFailure, Spawner>
  readonly restore: Restore
  /** The file and launch shape its memory peaks are recorded under; undefined records none. */
  readonly peakKey: (load: Load<D>) => { readonly artifactSha256: string; readonly launchShape: string } | undefined
  /** Runs beside a backend that has become ready. */
  readonly whenReady?: ((resident: Resident<D>, spare: SpareTime) => Effect.Effect<void>) | undefined
  readonly logUnexpectedExit: Effect.Effect<void>
}

/** An admitted request: its model's details and a slot on the backend. Release it when the response body completes. */
export type Lease<D extends LoadDetails> = D &
  Endpoint & {
    readonly modelId: string
    /** The backend passes over audio without speech. */
    readonly detectsVoice: boolean
    /** How long the request waited, excluding its own model's activation. */
    readonly waitedMs: number
    /** The queue when the lease was granted. */
    readonly active: number
    readonly slots: number
    readonly waiting: number
    readonly release: () => void
    /**
     * Reports that a call to the backend broke off, before the release. A crash closes the connection before
     * the exit is known, and the next request must not be given to a backend that is ending.
     */
    readonly broken: () => void
    /** Whether the lease's backend was stopped because memory turned critical. */
    readonly interrupted: () => boolean
    /** Stops the backend under a cancelled job; the next one starts it again. The lease stays held. */
    readonly kill: () => Effect.Effect<void>
  }

/** The runtime's lifecycle state for health and metadata. */
export interface Snapshot {
  /** disabled | idle | starting | running | draining | stopping | failed */
  readonly state: string
  /** The running model, "" without one. */
  readonly modelId: string
  readonly slots: number
  readonly active: number
  readonly waiting: number
  readonly capacity: number
  readonly accepting: boolean
}

/** Checks the model's files (sizes, no hashing), installing them when allowed. */
export const ensureInstalled = Effect.fnUntraced(function* (
  deps: Pick<RuntimeDeps, "catalog" | "modelsDir" | "install">,
  life: Life,
  modelId: string
): Effect.fn.Return<void, RuntimeFailure> {
  const { catalog, modelsDir, install } = deps
  const spec = catalog.byId(modelId)
  const installed =
    spec !== undefined
      ? (yield* installation(spec, modelsDir)).complete
      : ["bin", "gguf"].some((extension) => existsSync(join(modelsDir, `${modelId}.${extension}`)))
  if (installed) return
  if (install === undefined) return yield* new NotInstalledError({ modelId })
  yield* life.bound(install(modelId))
})

const NO_DEMAND: Demand = { unifiedBytes: 0, hostBytes: 0, acceleratorBytes: 0, confidence: "" }

interface State<D extends LoadDetails> {
  current: Resident<D> | undefined
  /** The model being stopped for or started, and the life that ends its switch. */
  loading: { readonly modelId: string; readonly life: Life } | undefined
  /** Leases held. */
  active: number
  /** Idle recovery or an unload is stopping the backend; requests are held. */
  claimed: boolean
  /** The model being unloaded and how many callers wait for it; requests for it are refused. */
  unloading: { readonly modelId: string; callers: number } | undefined
  /** The last start failed and nothing runs. */
  failed: boolean
  /** The gateway is stopping: no model starts. */
  stopping: boolean
  closed: boolean
}

type Work = Readonly<Record<"switches" | "watches" | "readyWork" | "reloads", Fibers>>

const refusalReason = (failed: RuntimeFailure): string | undefined => {
  if (failed instanceof QueueFullError) return "queue_full"
  if (failed instanceof QueueTimeoutError) return "queue_timeout"
  return failed instanceof UnavailableError ? "closed" : undefined
}

const supervise = <D extends LoadDetails>(deps: RuntimeDeps, kind: RuntimeKind<D>, work: Work) => {
  type Waiter = Queued<Lease<D>, RuntimeFailure>
  const { runtime, restore } = kind
  const { memory, hooks } = deps
  const spans = { attributes: { "localbase.runtime": runtime } }
  const activeRequests = Metric.withAttributes(Metrics.activeRequests, { runtime })
  const waitingRequests = Metric.withAttributes(Metrics.waitingRequests, { runtime })
  const queue: Array<Waiter> = []
  /** Ends the background reload of a restored model. */
  const life = new Life()
  const state: State<D> = {
    current: undefined,
    loading: undefined,
    active: 0,
    claimed: false,
    unloading: undefined,
    failed: false,
    stopping: false,
    closed: false
  }

  // ---- spare time --------------------------------------------------------------------------

  let lastUsed = performance.now()
  let disturbed = Deferred.makeUnsafe<void>()

  /** Ends work done in spare time, and starts the wait for more of it again. */
  const disturb = () => {
    lastUsed = performance.now()
    const ended = disturbed
    disturbed = Deferred.makeUnsafe<void>()
    Deferred.doneUnsafe(ended, Exit.void)
  }

  const othersBusy = () => deps.recovery?.busy() === true

  const spareTimeOf =
    (resident: Resident<D>): SpareTime =>
    (work) =>
      Effect.gen(function* () {
        const after = deps.spareAfterMs ?? SPARE_AFTER_MS
        let moment = disturbed
        while (true) {
          moment = disturbed
          if (state.current !== resident || state.closed || state.stopping) return "stopped" as const
          if (busy() || othersBusy()) lastUsed = performance.now()
          const left = after - (performance.now() - lastUsed)
          if (left <= 0 && !state.claimed && state.unloading === undefined) break
          const pause = Effect.sleep(Math.min(Math.max(left, UNLOAD_POLL_MS), SPARE_POLL_MS))
          yield* Effect.raceFirst(pause, Deferred.await(moment))
        }
        const needed = Effect.gen(function* () {
          while (!othersBusy()) yield* Effect.sleep(OTHERS_POLL_MS)
        })
        return yield* Effect.raceFirst(
          Effect.asSome(work),
          Effect.as(Effect.raceFirst(Deferred.await(moment), needed), Option.none())
        )
      }).pipe(Effect.withTracerEnabled(false))

  // ---- the queue ---------------------------------------------------------------------------

  const refuse = (waiter: Waiter, reason: RuntimeFailure) => {
    removeQueued(queue, waiter)
    answer(waiter, reason)
  }

  const refuseAll = (reason: RuntimeFailure) => {
    for (const waiter of [...queue]) refuse(waiter, reason)
  }

  const leaseOf = (waiter: Waiter, resident: Resident<D>): Lease<D> => {
    let released = false
    return {
      ...resident.load.details,
      baseUrl: resident.baseUrl,
      headers: resident.headers,
      modelId: resident.modelId,
      detectsVoice: resident.detectsVoice,
      waitedMs: waiter.dispatched - waiter.arrived,
      active: state.active,
      slots: kind.slots(resident.load.details),
      waiting: queue.length,
      release: () => {
        if (released) return
        released = true
        state.active--
        lastUsed = performance.now()
        pump()
      },
      broken: () => suspectEnd(resident),
      interrupted: () => resident.emergency,
      kill: () => stopResident(resident, STOP_CANCEL)
    }
  }

  const grant = (waiter: Waiter, resident: Resident<D>) => {
    removeQueued(queue, waiter)
    state.active++
    resident.served++
    if (waiter.dispatched === 0) waiter.dispatched = Date.now()
    waiter.lease = leaseOf(waiter, resident)
    Metric.withAttributes(Metrics.queueWait, { runtime, "gen_ai.request.model": waiter.model }).updateUnsafe(
      waiter.lease.waitedMs / 1000,
      Context.empty()
    )
    answer(waiter, undefined)
  }

  const beginSwitch = (waiter: Waiter) => {
    waiter.dispatching = true
    waiter.stopWaiting()
    waiter.dispatched = Date.now()
    const switchLife = new Life()
    state.loading = { modelId: waiter.model, life: switchLife }
    const switching = switchTo(switchLife, waiter.model, waiter.key)
    work.switches.fork(waiter.requester === undefined ? switching : Effect.withParentSpan(switching, waiter.requester))
  }

  /** Dispatches what can go, after every change to the queue or the backend. */
  const pump = (): void => {
    dispatch()
    activeRequests.updateUnsafe(state.active, Context.empty())
    waitingRequests.updateUnsafe(queue.length, Context.empty())
  }

  /** Dispatches from the head of the queue. Later requests never bypass a switch the head waits for. */
  const dispatch = (): void => {
    while (
      queue.length > 0 &&
      state.loading === undefined &&
      state.unloading === undefined &&
      !state.claimed &&
      !state.closed
    ) {
      const head = queue[0]!
      const { current } = state
      if (current !== undefined && current.modelId === head.model && current.key === head.key) {
        // The pump that follows its end, or finds it alive, goes on from here.
        if (current.suspect || current.proc.exited) return
        if (state.active >= kind.slots(current.load.details)) return
        grant(head, current)
      } else if (state.stopping) {
        refuse(head, unavailable())
      } else {
        if (state.active === 0) beginSwitch(head)
        return
      }
    }
  }

  const countRefusal = (refused: RuntimeFailure): Effect.Effect<void> => {
    const reason = refusalReason(refused)
    return reason === undefined
      ? Effect.void
      : Metric.update(Metric.withAttributes(Metrics.admissionRejected, { runtime, reason }), 1)
  }

  /**
   * Waits in the queue until the model is running and a slot is free. The queue deadline covers
   * waiting and model transitions, not the backend start this request itself triggers.
   */
  const acquire = Effect.fn(`${runtime}.acquire`, spans)(function* (
    modelId: string
  ): Effect.fn.Return<Lease<D>, RuntimeFailure> {
    const arrived = Date.now()
    disturb()
    yield* Effect.annotateCurrentSpan({ "gen_ai.request.model": modelId })
    const requester = Option.getOrUndefined(yield* Effect.option(Effect.currentSpan))
    const key = yield* kind.selectionKey(modelId)
    if (state.closed) return yield* unavailable()
    if (state.unloading?.modelId === modelId) return yield* new UnloadingError()
    if (queue.length >= deps.queueCapacity) return yield* new QueueFullError()
    const waiter = newQueued<Lease<D>, RuntimeFailure>(modelId, key, arrived, requester)
    queue.push(waiter)
    pump()
    const timed = timeWait(waiter, Effect.makeSpan(`${runtime}.queue`, spans))
    return yield* waitQueued(queue, waiter, deps.queueTimeoutMs, pump, (lease) => Effect.sync(lease.release), timed)
  }, Effect.tapError(countRefusal))

  // ---- switching ---------------------------------------------------------------------------

  const switchTo = (switchLife: Life, modelId: string, key: string) =>
    Effect.gen(function* () {
      const attempt = attemptSwitch(switchLife, modelId, key)
      const refused = yield* (
        deps.recovery === undefined
          ? Effect.map(attempt, ({ refused }) => refused)
          : deps.recovery.retryAfterRecovery(switchLife, runtime, attempt)
      ).pipe(Effect.catchDefect((defect) => Effect.succeed<RuntimeFailure>(failure(errorText(defect)))))
      state.loading = undefined
      // An eviction is not a failed start.
      state.failed = refused !== undefined && state.current === undefined && !switchLife.done
      if (refused !== undefined) {
        const span = yield* Effect.currentSpan.pipe(Effect.option)
        if (Option.isSome(span) && span.value instanceof RunSpan) span.value.setError(refused._tag, refused.message)
        while (queue[0]?.model === modelId && queue[0].key === key) refuse(queue[0], refused)
      }
      pump()
    }).pipe(
      Effect.withSpan(`${runtime}.load`, {
        attributes: { "localbase.runtime": runtime, "gen_ai.request.model": modelId }
      })
    )

  /** One try at a switch. */
  const attemptSwitch = (switchLife: Life, modelId: string, key: string) =>
    Effect.suspend(() => {
      let demand = NO_DEMAND
      let undone = false
      const sized = (d: Demand) => void (demand = d)
      const rolledBack = () => void (undone = true)
      return Effect.map(Effect.result(performSwitch(switchLife, modelId, key, sized, rolledBack)), (r): Attempt => ({
        demand,
        refused: Result.isFailure(r) ? r.failure : undefined,
        undone
      }))
    })

  const performSwitch = Effect.fnUntraced(function* (
    switchLife: Life,
    modelId: string,
    key: string,
    sized: (demand: Demand) => void,
    rolledBack: () => void
  ): Effect.fn.Return<void, RuntimeFailure, Spawner> {
    const next = yield* kind.prepare(switchLife, modelId, () => state.current, key)
    const load: Load<D> = { modelId, demand: next.demand, details: next.details }
    sized(load.demand)
    const previous = state.current
    if (next.keepsCurrent === true && previous !== undefined) {
      previous.key = key
      return
    }
    if (next.preflight !== undefined) yield* requireFit(load.demand, next.preflight)
    yield* next.beforeStop
    const evicted = yield* makeRoom(load.demand)
    let settled = false
    if (previous !== undefined) {
      yield* stopResident(previous, STOP_SWITCH)
      const switchesModel = next.replaces !== "" && next.replaces !== modelId
      if (next.preflight !== undefined && switchesModel && !switchLife.done) {
        yield* settleOrRestore(switchLife, previous, next.replaces, load, rolledBack)
        settled = true
      }
    }
    // What was stopped can take a moment to return its memory.
    if ((previous !== undefined || evicted > 0) && !settled && !switchLife.done) {
      yield* Effect.ignore(switchLife.bound(settle(memory, load.demand, hooks)))
    }
    if (switchLife.done) return yield* Effect.fail(switchLife.cause!)
    const started = yield* Effect.result(start(switchLife, key, load))
    if (Result.isFailure(started)) {
      if (switchLife.done) return yield* Effect.fail(switchLife.cause!)
      // A changed backend for the same model is not rolled back: the person chose it, and the old
      // one must not answer in its place.
      if (restore.when === "at-once" && previous !== undefined && previous.modelId !== modelId) {
        yield* logSwitchRollback(runtime, previous.modelId, modelId, started.failure)
        yield* restart(switchLife, previous)
      }
      return yield* Effect.fail(started.failure)
    }
    yield* makeCurrent(switchLife, started.success)
    yield* next.afterStart
  })

  /** Stops idle models before a load takes memory kept for the computer, when it then fits. Returns how many. */
  const makeRoom = Effect.fnUntraced(function* (demand: Demand) {
    const { recovery } = deps
    if (recovery === undefined || !memory.mayTakeReserve(demand)) return 0
    const admitted = memory.checkAdmission(demand, [runtime, ...recovery.idleIds(runtime)])
    return (yield* Effect.isSuccess(admitted)) ? yield* recovery.evictIdle() : 0
  })

  const requireFit = Effect.fnUntraced(function* (demand: Demand, context: RefusalContext) {
    yield* memory
      .checkAdmission(demand, [runtime])
      .pipe(Effect.tapError((refused) => logAdmissionRejected(runtime, refused, context)))
  })

  /** Waits for the stopped model's memory. If it never returns, the replaced model comes back. */
  const settleOrRestore = Effect.fnUntraced(function* (
    switchLife: Life,
    previous: Resident<D>,
    replaced: string,
    load: Load<D>,
    rolledBack: () => void
  ): Effect.fn.Return<void, RuntimeFailure, Spawner> {
    const settled = yield* Effect.result(switchLife.bound(settle(memory, load.demand, hooks)))
    if (Result.isSuccess(settled)) return
    const refused = settled.failure
    if (switchLife.done || !(refused instanceof AdmissionError)) {
      return yield* Effect.fail(switchLife.cause ?? refused)
    }
    if (restore.when === "memory-returns" && !(yield* restore.reactivate(replaced, load.modelId))) return
    rolledBack()
    yield* logRolledBack(runtime, replaced, load.modelId, refused)
    if (restore.when === "at-once") yield* restart(switchLife, previous)
    else if (!state.closed) work.reloads.fork(reloadWhenAdmitted(restore, replaced))
    return yield* Effect.fail(refused)
  })

  const restart = Effect.fnUntraced(function* (switchLife: Life, previous: Resident<D>) {
    if (switchLife.done) return // a backend started now would be stopped at once
    const restarted = yield* Effect.result(start(switchLife, previous.key, previous.load))
    if (Result.isSuccess(restarted)) yield* Effect.ignore(makeCurrent(switchLife, restarted.success))
  })

  /** Loads a restored model once memory admits it, unless something else started meanwhile. */
  const reloadWhenAdmitted = Effect.fn(
    `${runtime}.reload`,
    spans
  )(function* (policy: Extract<Restore, { when: "memory-returns" }>, modelId: string) {
    const reload = Effect.gen(function* () {
      const demand = yield* policy.demand(life, modelId)
      yield* life.bound(settle(memory, demand, hooks))
      const vacant = state.current === undefined && state.loading === undefined && queue.length === 0 && !state.closed
      if (vacant && policy.isActive(modelId)) {
        yield* life.bound(Effect.map(acquire(modelId), (lease) => lease.release()))
      }
    })
    yield* reload.pipe(Effect.catch((err) => (life.done ? Effect.void : logReloadFailed(runtime, modelId, err))))
  })

  // ---- the backend -------------------------------------------------------------------------

  const start = Effect.fnUntraced(function* (
    switchLife: Life,
    key: string,
    load: Load<D>
  ): Effect.fn.Return<Resident<D>, RuntimeFailure, Spawner> {
    const { target } = load.details
    const chosen = target !== undefined && (target.manual || target.imported)
    const failed = startFailed(runtime, chosen ? target.backend.id : undefined)
    const command = yield* Effect.result(kind.command(switchLife, load))
    if (Result.isFailure(command)) {
      return yield* command.failure instanceof LaunchError ? Effect.fail(command.failure) : failed(command.failure)
    }
    const backend = yield* launch({
      ...command.success,
      runtime,
      modelId: load.modelId,
      demand: load.demand,
      memory,
      root: kind.rootDir,
      foreignListenerOK: target?.backend.launch !== undefined,
      life: switchLife,
      failed
    })
    return { ...backend, key, load, served: 0, suspect: false }
  })

  /** Makes a started backend current, unless its switch was ended meanwhile. */
  const makeCurrent = Effect.fnUntraced(function* (
    switchLife: Life,
    resident: Resident<D>
  ): Effect.fn.Return<void, RuntimeFailure> {
    if (state.closed) {
      yield* stopResident(resident, STOP_SHUTDOWN)
      return yield* unavailable()
    }
    if (switchLife.done) {
      resident.emergency = true
      yield* stopResident(resident, STOP_MEMORY)
      return yield* Effect.fail(switchLife.cause!)
    }
    state.current = resident
    work.watches.fork(watch(resident))
    if (kind.whenReady !== undefined) {
      resident.readyWork = work.readyWork.fork(kind.whenReady(resident, spareTimeOf(resident)))
    }
  })

  const vacate = (resident: Resident<D>): boolean => {
    if (state.current !== resident) return false
    state.current = undefined
    disturb()
    return true
  }

  /** Holds the queue until the backend has ended or has outlived the notice of an exit. */
  const suspectEnd = (resident: Resident<D>): void => {
    if (state.current !== resident || resident.suspect) return
    resident.suspect = true
    const ended = Effect.raceFirst(Deferred.await(resident.stop), Deferred.await(resident.proc.done))
    const cleared = Effect.sync(() => {
      resident.suspect = false
      pump()
    })
    work.watches.fork(Effect.andThen(Effect.timeoutOption(ended, EXIT_NOTICE_MS), cleared))
  }

  const stopResident = (resident: Resident<D>, reason: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      vacate(resident)
      return stopBackend(runtime, resident, reason)
    })

  const watch = (resident: Resident<D>) => {
    const { store } = deps
    const key = kind.peakKey(resident.load)
    return watchBackend({
      runtime,
      backend: resident,
      hooks,
      record: store === undefined || key === undefined ? undefined : { store, ...key },
      vacate: () => vacate(resident),
      exited: Effect.suspend(() =>
        kind.logUnexpectedExit.pipe(
          Effect.annotateLogs({
            event: "runtime.exited",
            runtime,
            model_id: resident.modelId,
            error: resident.proc.exitErr()
          })
        )
      ),
      after: pump
    })
  }

  // ---- stopping ----------------------------------------------------------------------------

  /** Rejects queued work with reason and stops the backend, busy or not (memory critical). */
  const emergencyStop = Effect.fn(
    `${runtime}.emergencyStop`,
    spans
  )(function* (reason: RuntimeFailure) {
    const { current } = state
    if (current !== undefined) current.emergency = true
    refuseAll(reason)
    state.loading?.life.cancel(reason)
    if (current === undefined) return
    yield* stopResident(current, STOP_MEMORY)
    // Not another model's, which can go on for as long as that model stays.
    if (current.readyWork !== undefined) yield* Fiber.await(current.readyWork)
  })

  /**
   * Ends a load in flight and starts no other. A model already loaded goes on serving what it holds
   * until close.
   */
  const stopLoads = (): void => {
    state.stopping = true
    disturb()
    state.loading?.life.cancel(unavailable())
    pump()
  }

  /** Rejects queued work and stops the backend, after a switch in flight has finished. */
  const close = Effect.fnUntraced(function* () {
    state.closed = true
    disturb()
    refuseAll(unavailable())
    state.loading?.life.cancel(unavailable())
    life.cancel(unavailable())
    yield* work.reloads.await
    yield* work.switches.await
    if (state.current !== undefined) yield* stopResident(state.current, STOP_SHUTDOWN)
    // Both write to the store, which is closed after this.
    yield* work.watches.await
    yield* work.readyWork.await
  })

  /**
   * Drains modelId and stops it, waiting up to waitMs for in-flight requests (0: refuse at once if
   * any). Requests for the model are refused until the drain ends, queued ones included. Returns the
   * reserved bytes it freed.
   */
  const unload = Effect.fn(
    `${runtime}.unload`,
    spans
  )(function* (modelId: string, waitMs: number): Effect.fn.Return<number, RuntimeFailure> {
    const resident = state.current
    if (resident?.modelId !== modelId) return yield* new NotLoadedError()
    const busyError = () => new BusyError({ modelId, inFlight: state.active })
    const otherUnload = state.unloading !== undefined && state.unloading.modelId !== modelId
    if (state.loading !== undefined || otherUnload || (waitMs <= 0 && state.active > 0)) return yield* busyError()
    const deadline = Date.now() + waitMs
    const stopWhenDrained = Effect.gen(function* () {
      while (true) {
        if (state.current !== resident) return 0 // stopped meanwhile: memory pressure or a crash
        if (state.active === 0 && state.loading === undefined && !state.claimed) return yield* stopUnloaded(resident)
        if (Date.now() > deadline) return yield* busyError()
        yield* Effect.sleep(UNLOAD_POLL_MS)
      }
    })
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        const unloading = (state.unloading ??= { modelId, callers: 0 })
        unloading.callers++
        disturb()
        for (const waiter of [...queue]) if (waiter.model === modelId) refuse(waiter, new UnloadingError())
        return unloading
      }),
      () => stopWhenDrained,
      (unloading) =>
        Effect.sync(() => {
          if (--unloading.callers === 0) state.unloading = undefined
          pump()
        })
    )
  })

  const stopUnloaded = (resident: Resident<D>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        state.claimed = true
        return resident.res.bytes()
      }),
      (freed) => Effect.as(stopResident(resident, STOP_UNLOAD), freed),
      () => Effect.sync(() => (state.claimed = false))
    )

  // ---- idle recovery -----------------------------------------------------------------------

  /** Serving, starting or with work queued. */
  const busy = (): boolean => state.active > 0 || state.loading !== undefined || queue.length > 0

  const idle = (): boolean => state.current !== undefined && !state.claimed && !state.closed && !busy()

  const recoverable = {
    runtimeId: () => runtime,
    idle,
    busy,
    claimIdle: () => {
      if (!idle()) return false
      state.claimed = true
      disturb()
      return true
    },
    stopClaimed: () =>
      Effect.suspend(() => (state.current === undefined ? Effect.void : stopResident(state.current, STOP_MEMORY))),
    unclaim: () => {
      if (!state.claimed) return
      state.claimed = false
      pump()
    },
    emergencyStop
  } satisfies IdlePeer

  // ---- state -------------------------------------------------------------------------------

  const phase = (): string => {
    const { current } = state
    if (state.closed) return "stopping"
    if (state.loading !== undefined) return "starting"
    if (current === undefined) return state.failed ? "failed" : "idle"
    return queue.length > 0 && queue[0]!.model !== current.modelId && state.active > 0 ? "draining" : "running"
  }

  const snapshot = (): Snapshot => {
    const running = state.closed || state.loading !== undefined ? undefined : state.current
    return {
      state: phase(),
      modelId: running?.modelId ?? "",
      slots: running === undefined ? 0 : kind.slots(running.load.details),
      active: state.active,
      waiting: queue.length,
      capacity: deps.queueCapacity,
      accepting: !state.closed
    }
  }

  return {
    ...recoverable,
    acquire,
    unload,
    stopLoads,
    close,
    snapshot,
    /** The running backend and its load, if any. */
    resident: () => state.current,
    /** The running backend's pid, 0 without one. */
    runningPid: () => state.current?.proc.pid ?? 0,
    /** Whether modelId is being started now. */
    loading: (modelId: string) => state.loading?.modelId === modelId,
    /** The models this runtime holds: the running one and the one being started. */
    loadedOrLoading: () => [state.current?.modelId, state.loading?.modelId].filter((id) => id !== undefined),
    /** Requests running now and waiting. */
    activity: () => ({ inFlight: state.active, queued: queue.length })
  }
}

export type Supervisor<D extends LoadDetails> = ReturnType<typeof supervise<D>>

/** A runtime of the given kind. When the caller has a scope, closing it closes the runtime. */
export const makeSupervisor = <D extends LoadDetails>(
  deps: RuntimeDeps,
  kind: RuntimeKind<D>
): Effect.Effect<Supervisor<D>, never, Spawner> => {
  if (deps.queueCapacity <= 0) deps.queueCapacity = DEFAULT_QUEUE_CAPACITY
  if (deps.queueTimeoutMs <= 0) deps.queueTimeoutMs = DEFAULT_QUEUE_TIMEOUT_MS
  return scopedRuntime(["switches", "watches", "readyWork", "reloads"], (work) => supervise(deps, kind, work))
}
