// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The life of one resident backend process: admission, launch, readiness, memory sampling, crash
 * detection and a stop that happens exactly once.
 */
import { Deferred, Effect, Exit, Metric, Result, type Scope } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { type Controller, ReservationExistsError } from "../memory/controller.ts"
import type { Demand } from "../memory/estimate.ts"
import { footprint } from "../memory/host.ts"
import * as Metrics from "../obs/Metrics.ts"
import type { Store } from "../store/handle.ts"
import { joinHostPort } from "../shared/address.ts"
import { errorText } from "../shared/errors.ts"
import type { Access, Endpoint } from "./access.ts"
import {
  BackendStartError,
  failure,
  LaunchError,
  type RuntimeFailure,
  StartupFailedError,
  unavailable
} from "./errors.ts"
import {
  logAdmissionRejected,
  logStartFailed,
  logStopped,
  MEMORY_SETTLE_INTERVAL_MS,
  MEMORY_SETTLE_TIMEOUT_MS,
  settleAfterStop,
  STOP_CRASH
} from "./events.ts"
import { Life } from "./life.ts"
import { checkPortFree, LOAD_STOP_GRACE_MS, type Process, startProcess, STOP_GRACE_MS } from "./process.ts"
import { recordBackend } from "./survivors.ts"

/** How often a running model's memory is sampled. */
export const SAMPLE_PERIOD_MS = 5000
const SAMPLE_TIMEOUT_MS = 4000

/** What tests change: how a backend's memory is read, how often, and the settle after a stop. */
export interface Hooks {
  /** Reads a backend's memory; `sampling` ends when the backend stops. Default: footprint. */
  readonly sample?: ((pid: number, sampling: Life) => Effect.Effect<number | undefined>) | undefined
  readonly samplePeriodMs?: number | undefined
  readonly settleMs?: number | undefined
  readonly settleStepMs?: number | undefined
}

export interface Backend extends Endpoint {
  readonly modelId: string
  /** It passes over audio without speech. */
  readonly detectsVoice: boolean
  readonly proc: Process
  readonly res: { bytes(): number; release(): void; materialize(pid: number): void }
  /** Completed when the backend is stopped on purpose. */
  readonly stop: Deferred.Deferred<void>
  /** Ends with the backend, so a stop does not wait out a memory sample. */
  readonly sampling: Life
  /** Set by whoever ends the backend first; later callers wait on it. */
  stopped: Deferred.Deferred<void> | undefined
  /** Stopped because memory turned critical. */
  emergency: boolean
}

/** Waits for memory the previous backend held to be admissible again. */
export const settle = (memory: Controller, demand: Demand, hooks: Hooks) =>
  settleAfterStop(
    memory,
    demand,
    hooks.settleMs ?? MEMORY_SETTLE_TIMEOUT_MS,
    hooks.settleStepMs ?? MEMORY_SETTLE_INTERVAL_MS
  )

/**
 * Logs a failed start and fails with it. A backend the person chose, or an imported model, reports
 * its own error, and one this computer can't run says what is missing.
 */
export const startFailed =
  (runtime: string, ownBackendId: string | undefined) =>
  (cause: unknown): Effect.Effect<never, RuntimeFailure> => {
    const detail = errorText(cause)
    return logStartFailed(runtime, detail).pipe(
      Effect.andThen(
        Effect.fail(
          cause instanceof LaunchError
            ? cause
            : ownBackendId === undefined
              ? new StartupFailedError({ detail })
              : new BackendStartError({ backendId: ownBackendId, detail })
        )
      )
    )
  }

/** How a model's backend is started and recognised as ready. */
export interface LaunchCommand {
  readonly name: string
  readonly bin: string
  readonly args: ReadonlyArray<string>
  readonly cwd?: string | undefined
  /** Added to what the backend inherits; undefined takes a variable out. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly access: Access
  readonly host: string
  readonly port: number
  readonly health: string
  readonly budgetMs: number
  readonly annotations: Readonly<Record<string, unknown>>
  /** A transcription backend that passes over audio without speech. */
  readonly detectsVoice?: boolean | undefined
  /** A further reservation, held only while the backend loads. */
  readonly admit?: Effect.Effect<void, RuntimeFailure, Scope.Scope> | undefined
  /** Refuses a healthy backend that did not start as planned. */
  readonly verify?: ((proc: Process) => Effect.Effect<RuntimeFailure | undefined>) | undefined
}

export interface Launch extends LaunchCommand {
  readonly runtime: string
  readonly modelId: string
  readonly demand: Demand
  readonly memory: Controller
  /** Where the process is recorded so a later gateway can stop it. */
  readonly root: string
  /** The launch may serve its port from outside its process group (a container). */
  readonly foreignListenerOK: boolean
  /** Ending it abandons the load. */
  readonly life: Life
  readonly failed: (cause: unknown) => Effect.Effect<never, RuntimeFailure>
}

const reserve = Effect.fnUntraced(function* (o: Launch) {
  const reserved = yield* Effect.result(o.memory.reserve(o.runtime, o.demand))
  if (Result.isSuccess(reserved)) return reserved.success
  if (o.life.done) return yield* Effect.fail(o.life.cause!) // ended on purpose, not refused for memory
  const e = reserved.failure
  if (e instanceof ReservationExistsError) return yield* failure(e.message)
  yield* logAdmissionRejected(o.runtime, e, [], o.name)
  return yield* Effect.fail(e)
})

/**
 * Reserves the demand, starts the process and waits until it answers its health check. Any other
 * outcome, including interruption, stops the process and releases the reservation.
 */
const launchUnmeasured = Effect.fnUntraced(function* (o: Launch) {
  const free = yield* Effect.result(checkPortFree(o.host, o.port))
  if (Result.isFailure(free)) return yield* o.failed(free.failure)
  let proc: Process | undefined
  // Acquired uninterruptibly, so no interrupt can land between the reservation and its release.
  return yield* Effect.acquireUseRelease(
    reserve(o),
    (res) => start(o, res, (child) => (proc = child)).pipe(Effect.scoped),
    (res, exit) =>
      Exit.isSuccess(exit)
        ? Effect.void
        : Effect.suspend(() => (proc === undefined ? Effect.void : proc.stop(LOAD_STOP_GRACE_MS))).pipe(
            Effect.andThen(Effect.sync(() => res.release()))
          )
  )
})

/** {@link launchUnmeasured} in its span, counted and timed. */
export const launch = (o: Launch) =>
  Effect.suspend(() => {
    const began = Date.now()
    const { runtime, modelId } = o
    return launchUnmeasured(o).pipe(
      Effect.onExit((exit) => {
        const ready = Exit.isSuccess(exit)
        const result = ready ? "ready" : "failed"
        const started = Metric.update(Metric.withAttributes(Metrics.backendStarts, { runtime, result }), 1)
        const took = (Date.now() - began) / 1000
        const labels = { runtime, "gen_ai.request.model": modelId }
        return ready
          ? Effect.andThen(started, Metric.update(Metric.withAttributes(Metrics.backendStartDuration, labels), took))
          : started
      }),
      Effect.withSpan("runtime.launch", {
        attributes: { "localbase.runtime": runtime, "localbase.backend": o.name, "gen_ai.request.model": modelId }
      })
    )
  })

const start = (o: Launch, res: Backend["res"], spawned: (child: Process) => void) =>
  Effect.gen(function* () {
    if (o.admit !== undefined) yield* o.admit
    yield* Effect.logInfo(`Starting ${o.name} for ${o.modelId}.`).pipe(
      Effect.annotateLogs({
        event: "runtime.starting",
        runtime: o.runtime,
        model_id: o.modelId,
        ...o.annotations,
        demand_bytes: o.demand.unifiedBytes,
        demand_confidence: o.demand.confidence
      })
    )
    const started = yield* Effect.result(
      // Uninterruptible: a child spawned but not yet handed over would have no owner.
      startProcess(o.name, o.bin, o.args, { cwd: o.cwd, env: { ...o.env, ...o.access.env } }).pipe(
        Effect.tap((child) => Effect.sync(() => spawned(child))),
        Effect.uninterruptible
      )
    )
    if (Result.isFailure(started)) return yield* o.failed(started.failure)
    const child = started.success
    yield* recordBackend(o.root, o.runtime, o.port, child.pid, Deferred.await(child.done))
    child.foreignListenerOK = o.foreignListenerOK
    const { headers, basePath } = o.access
    const baseUrl = `http://${joinHostPort(o.host, o.port)}${basePath}`
    const healthy = yield* Effect.result(o.life.bound(child.waitHealthy(baseUrl + o.health, o.budgetMs, headers)))
    if (Result.isFailure(healthy)) {
      yield* child.stop(LOAD_STOP_GRACE_MS)
      return yield* o.failed(healthy.failure)
    }
    const refused = o.verify === undefined ? undefined : yield* o.verify(child)
    if (refused !== undefined) {
      yield* child.stop(STOP_GRACE_MS)
      yield* logStartFailed(o.runtime, refused.message)
      return yield* Effect.fail(refused)
    }
    res.materialize(child.pid)
    yield* Effect.logInfo(`${o.name} is ready for ${o.modelId}.`).pipe(
      Effect.annotateLogs({ event: "runtime.ready", runtime: o.runtime, model_id: o.modelId, pid: child.pid })
    )
    const backend: Backend = {
      modelId: o.modelId,
      detectsVoice: o.detectsVoice === true,
      proc: child,
      res,
      baseUrl,
      headers,
      stop: Deferred.makeUnsafe<void>(),
      sampling: new Life(),
      stopped: undefined,
      emergency: false
    }
    return backend
  })

/** Logs the stop, releases the reservation and wakes whoever else waits for this backend's end. */
const released = (runtime: string, b: Backend, reason: string, done: Deferred.Deferred<void>) =>
  logStopped(runtime, b.modelId, reason, b.res.bytes(), b.proc.pid).pipe(
    Effect.andThen(Effect.sync(() => b.res.release())),
    Effect.andThen(Metric.update(Metric.withAttributes(Metrics.backendExits, { runtime, reason }), 1)),
    Effect.andThen(Deferred.succeed(done, undefined))
  )

const claimEnd = (b: Backend): Deferred.Deferred<void> => {
  const done = Deferred.makeUnsafe<void>()
  b.stopped = done
  b.sampling.cancel(unavailable())
  return done
}

/** Stops b once; a second caller waits until the first has released the memory. */
export const stopBackend = (runtime: string, b: Backend, reason: string): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (b.stopped !== undefined) return Deferred.await(b.stopped)
    const done = claimEnd(b)
    Deferred.doneUnsafe(b.stop, Exit.void)
    return b.proc.stop(STOP_GRACE_MS).pipe(
      Effect.andThen(released(runtime, b, reason, done)),
      Effect.ensuring(Deferred.succeed(done, undefined)),
      Effect.asVoid,
      Effect.uninterruptible,
      Effect.withSpan("runtime.stopBackend", {
        attributes: { "localbase.runtime": runtime, "localbase.stop.reason": reason, "gen_ai.request.model": b.modelId }
      })
    )
  })

export interface Watch {
  readonly runtime: string
  readonly backend: Backend
  readonly hooks: Hooks
  /** Where observed memory peaks are recorded; undefined records none. */
  readonly record: { readonly store: Store; readonly artifactSha256: string; readonly launchShape: string } | undefined
  /** Clears the runtime's slot if this backend still holds it, and says whether it did. */
  readonly vacate: () => boolean
  readonly exited: Effect.Effect<void>
  /** Runs once the crashed backend's memory is released. */
  readonly after: () => void
}

/**
 * Samples the backend's peak memory until it stops. An exit nobody asked for empties the slot, so the
 * next request starts it again.
 */
export const watchBackend = (o: Watch): Effect.Effect<void, never, ChildProcessSpawner.ChildProcessSpawner> => {
  const b = o.backend
  const record = process.platform === "darwin" ? o.record : undefined
  let peak = 0
  const read = () =>
    o.hooks.sample !== undefined
      ? o.hooks.sample(b.proc.pid, b.sampling)
      : b.sampling.bound(footprint(b.proc.pid, o.runtime)).pipe(Effect.orElseSucceed(() => undefined))
  const sample = Effect.gen(function* () {
    if (record === undefined) return
    const bytes = yield* read().pipe(
      Effect.timeoutOrElse({ duration: SAMPLE_TIMEOUT_MS, orElse: () => Effect.succeed(undefined) })
    )
    // A stopped backend leaves the store alone; a write already begun finishes.
    if (bytes === undefined || bytes <= peak || b.sampling.done) return
    const written = yield* Effect.result(
      record.store.recordObservedPeak({
        modelId: b.modelId,
        artifactSha256: record.artifactSha256,
        launchShape: record.launchShape,
        peakBytes: bytes,
        method: "footprint"
      })
    )
    // Only a recorded peak counts: a failed write comes round again at the next sample.
    if (Result.isFailure(written)) yield* record.store.writeFailed("observed-peak", written.failure)
    else peak = bytes
  })
  const crashed = Effect.suspend(() => {
    if (!o.vacate()) return Effect.void
    return o.exited.pipe(
      Effect.andThen(
        Effect.suspend(() => (b.stopped !== undefined ? Effect.void : released(o.runtime, b, STOP_CRASH, claimEnd(b))))
      ),
      Effect.andThen(Effect.sync(o.after)),
      Effect.uninterruptible
    )
  })
  return Effect.gen(function* () {
    yield* sample
    while (true) {
      const next = yield* Effect.raceAll([
        Deferred.await(b.stop).pipe(Effect.as("stop" as const)),
        Deferred.await(b.proc.done).pipe(Effect.as("exit" as const)),
        Effect.sleep(o.hooks.samplePeriodMs ?? SAMPLE_PERIOD_MS).pipe(Effect.as("tick" as const))
      ])
      if (next === "stop") return
      if (next === "exit") return yield* crashed
      yield* sample
    }
  }).pipe(Effect.ensuring(Effect.sync(() => b.sampling.cancel(unavailable()))))
}
