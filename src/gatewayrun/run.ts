// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `serve`: takes the root, builds the runtimes and the gateway, listens, and serves until told to
 * stop. Each step is in the file named for it; the order here is the order things start, and the
 * scope's finalizers undo it.
 */
import { BunServices } from "@effect/platform-bun"
import { Context, Deferred, Duration, Effect, Layer, Schedule } from "effect"
import { FEED_CHECK_INTERVAL } from "../catalog/feed.ts"
import { makeFeedCheck } from "../catalog/scheduler.ts"
import { DocumentError } from "../conf/conf.ts"
import { EnvironmentError } from "../conf/environment.ts"
import * as GatewayConfig from "../conf/GatewayConfig.ts"
import type { Listening } from "../gateway/listener.ts"
import * as Telemetry from "../obs/Telemetry.ts"
import { detached } from "../otlp/trace.ts"
import { canonicalOrSelf } from "../root/canonical.ts"
import { PressureMonitor } from "../runtime/pressure.ts"
import { errorText } from "../shared/errors.ts"
import { KINDS } from "../store/config.ts"
import { encryptFilesLater, logSecrets } from "../secrets/status.ts"
import * as Store from "../store/store.ts"
import { get as buildInfo, Version } from "../version/version.ts"
import { makeGateway } from "./gateway.ts"
import { firstRunLinkAllowed, issueFirstRunLink, openListener } from "./listener.ts"
import { BadInput, ListenerFailed, type ServeOptions } from "./options.ts"
import { makeRuntimes, type Runtimes } from "./runtimes.ts"
import { labStopStuck, stopDeadline, stopInOrder } from "./shutdown.ts"
import { loadCatalog, openRoot, preflight, rootRefusal, startupConfig } from "./startup.ts"

export { connectionLimits, firstRunLinkAllowed } from "./listener.ts"
export { BadInput, ListenerFailed, type MediaOptions, OpenFailed, type Reporter, type ServeOptions } from "./options.ts"
export { labStopStuck } from "./shutdown.ts"
export { preflight, ROOT_REFUSAL, rootRefusal, runningOverrides } from "./startup.ts"

/** What a served gateway gives its run. */
export class Serving extends Context.Service<
  Serving,
  {
    /** Fails once the listener has failed and the failure was logged; never succeeds. */
    readonly failed: Effect.Effect<never, ListenerFailed>
  }
>()("localbase/gatewayrun/Serving") {}

/** What the run tells the gateway, and the gateway the run, about a stop. */
export interface StopHooks {
  /** The signal that stopped the run, for the stopping line ("" when it was stopped otherwise). */
  readonly signal?: (() => string) | undefined
  /** Called when the stop on a signal begins: a second signal then ends the process at once. */
  readonly begins?: (() => void) | undefined
}

/** The catalog feed check and the memory pressure monitor. A check in flight is not cut short. */
const startMonitors = Effect.fnUntraced(function* (
  rootDir: string,
  catalog: Parameters<typeof makeFeedCheck>[1],
  runtimes: Runtimes
) {
  const feed = yield* Effect.forkScoped(
    Effect.uninterruptible(makeFeedCheck(rootDir, catalog)).pipe(
      Effect.repeat(Schedule.spaced(Duration.millis(FEED_CHECK_INTERVAL))),
      Effect.asVoid
    )
  )
  // Memory pressure: constrained stops idle runtimes; critical stops them all.
  const monitor = new PressureMonitor(runtimes.memory, runtimes.recovery)
  const videoJobs = runtimes.videoJobs
  if (videoJobs !== undefined) monitor.failVideo = Effect.ignore(videoJobs.failActiveForMemoryPressure())
  const pressure = yield* Effect.forkScoped(monitor.run())
  return [pressure, feed]
})

/** Completes with a failure once the listener has failed for good, after logging it. */
const watchListener = Effect.fnUntraced(function* (listening: Listening) {
  const failed = yield* Deferred.make<never, ListenerFailed>()
  yield* Effect.forkScoped(
    listening.failed.pipe(
      Effect.flatMap((cause) =>
        Effect.logError("Listener failed.").pipe(
          Effect.annotateLogs({ event: "gateway.error", error: errorText(cause) }),
          Effect.andThen(Deferred.fail(failed, new ListenerFailed({ cause })))
        )
      )
    )
  )
  return failed
})

/** The gateway, served until the scope closes. */
const serve = (options: ServeOptions, hooks: StopHooks) =>
  Effect.gen(function* () {
    const settings = yield* GatewayConfig.GatewayConfig
    const store = yield* Store.Service
    const eventLog = yield* Telemetry.EventLog

    const opened = yield* openRoot(settings)
    const { root, noAuth } = opened
    const catalog = yield* loadCatalog(root.dir)
    const config = yield* startupConfig(store, options.llmHost ?? "")
    const runtimes = yield* makeRuntimes({ options, settings, root, store, catalog, config })
    const deadline = yield* stopDeadline
    const gateway = yield* makeGateway({
      options,
      settings,
      opened,
      store,
      catalog,
      config,
      runtimes,
      logOutages: () => eventLog.sink.outages()
    })
    const { server } = gateway
    const listening = yield* openListener(server, options, settings, store, noAuth)
    gateway.listeningAt(listening.address)
    const monitors = yield* startMonitors(root.dir, catalog, runtimes)
    if (gateway.onReady !== undefined && server.isReady()) yield* gateway.onReady

    const baseURL = "http://" + listening.address
    const loginLink = firstRunLinkAllowed(noAuth, gateway.browser.enabled(), opened.serviceToken)
      ? yield* issueFirstRunLink(store, root, listening.address)
      : ""
    yield* Effect.logInfo("LocalBase listening on " + baseURL).pipe(
      Effect.annotateLogs({
        event: "gateway.started",
        root: root.dir,
        memory_gb: runtimes.memoryGB,
        auth: !noAuth,
        version: Version,
        commit: buildInfo().commit
      })
    )
    const enabled: Record<string, boolean> = {}
    for (const k of KINDS) enabled[k] = k === "llm" || (config.selected[k] ?? []).length > 0
    options.reporter?.started(baseURL, enabled, loginLink)

    yield* logSecrets(root.dir, store)
    yield* Effect.forkScoped(encryptFilesLater(root.dir, store))

    const listenerFailed = yield* watchListener(listening)
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        const failed = Deferred.isDoneUnsafe(listenerFailed)
        if (!failed) {
          hooks.begins?.()
          const signal = hooks.signal?.() ?? ""
          yield* Effect.logInfo(signal === "" ? "Shutting down." : "Shutting down on " + signal + ".").pipe(
            Effect.annotateLogs({ event: "gateway.stopping" })
          )
        }
        server.stopping()
        const startedAt = Date.now()
        deadline.arm(server)
        const running = { ...runtimes, server, listening, monitors }
        yield* stopInOrder(running, startedAt, options.stopStuck ?? labStopStuck)
        yield* Effect.logInfo("LocalBase stopped.").pipe(Effect.annotateLogs({ event: "gateway.stopped" }))
        // Not after a failed listener: the run fails with it instead.
        if (!failed) options.reporter?.stopped()
      })
    )
    return Serving.of({ failed: Deferred.await(listenerFailed) })
  })

const STOP_SIGNALS: ReadonlyArray<readonly [NodeJS.Signals, string]> = [
  ["SIGINT", "interrupt"],
  ["SIGTERM", "terminated"]
]

/**
 * Listens for the stop signals until the scope closes, ahead of the runtime's own listener, which may
 * start the stop at once. Once the stop has begun, a second signal ends the process: the listeners go
 * and the signal is raised again for its default action.
 */
const stopSignals = Effect.gen(function* () {
  let received = ""
  let stopping = false
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      STOP_SIGNALS.map(([signal, name]) => {
        const on = () => {
          if (stopping) {
            process.removeAllListeners(signal)
            process.kill(process.pid, signal)
            return
          }
          if (received === "") received = name
        }
        process.prependListener(signal, on)
        return () => process.off(signal, on)
      })
    ),
    (off) => Effect.sync(() => off.forEach((f) => f()))
  )
  const hooks: StopHooks = {
    signal: () => received,
    begins: () => {
      if (received !== "") stopping = true
    }
  }
  return hooks
})

/** A refusal in the configuration's own words (an environment variable, a flag out of range) is bad input. */
const badDocument = <A, E, R>(e: Effect.Effect<A, E, R>) =>
  e.pipe(
    Effect.catchIf(
      (err): err is E & (DocumentError | EnvironmentError) =>
        err instanceof DocumentError || err instanceof EnvironmentError,
      (d) => Effect.fail(new BadInput({ message: d.message }))
    )
  )

/** The gateway as one Layer, stopped by closing it. */
export const layer = (options: ServeOptions, hooks: StopHooks = {}) => {
  const refused = rootRefusal(options)
  if (refused !== undefined) return Layer.effect(Serving, Effect.fail(refused))
  return Layer.unwrap(
    Effect.gen(function* () {
      const settings = yield* GatewayConfig.GatewayConfig
      yield* preflight(yield* canonicalOrSelf(settings.paths.root))
      return Layer.effect(Serving, serve(options, hooks)).pipe(
        Layer.provide(Telemetry.layer(settings, { level: options.logLevel, eventsToStderr: options.eventsToStderr }))
      )
    })
  ).pipe(
    Layer.provideMerge(Layer.unwrap(Effect.as(options.open ?? Effect.void, GatewayConfig.layer(options)))),
    Layer.provide(BunServices.layer)
  )
}

/**
 * Serves until interrupted (SIGINT or SIGTERM through BunRuntime.runMain), or until the listener
 * fails. A stop that comes while the run is still starting waits: startup finishes, then everything
 * it opened is closed in order.
 */
export const run = (options: ServeOptions): Effect.Effect<void, RunError> => {
  const refused = rootRefusal(options)
  if (refused !== undefined) return Effect.fail(refused)
  return Effect.scoped(
    Effect.gen(function* () {
      options.reporter?.streaming?.()
      const hooks = yield* stopSignals
      options.afterSignals?.()
      const served = yield* badDocument(Effect.uninterruptible(Layer.build(layer(options, hooks))))
      return yield* Context.get(served, Serving).failed
    })
  ).pipe(detached)
}

/** What a run fails with: bad input, or what kept it from starting or serving. */
export type RunError = Exclude<Layer.Error<ReturnType<typeof layer>>, DocumentError> | BadInput | ListenerFailed
