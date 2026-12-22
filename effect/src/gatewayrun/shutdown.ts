// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Stopping, one thing at a time, inside the 15 s a service manager allows: health turns 503, loads in
 * flight end, runs end as interrupted, the monitors stop, the listener drains for what is left of
 * 9 s, video jobs stop, an accepted install gets 3 s, imports 3 s, then every runtime closes and the
 * held-back log lines are written. At 12 s every backend is killed; at 13.5 s the process exits.
 */
import { Effect, Fiber } from "effect"
import type { Server } from "../gateway/server.ts"
import type { Listening } from "../gateway/listener.ts"
import type { Library } from "../library/library.ts"
import type { LLM } from "../runtime/llm.ts"
import { killAllBackends } from "../runtime/process.ts"
import type { Service } from "../runtime/service.ts"
import { releaseBuild } from "../version/version.ts"
import type { Manager as VideoManager } from "../video/jobs.ts"

export const STOP_DRAIN_FOR_MS = 9_000
export const STOP_KILL_AT_MS = 12_000
export const STOP_EXIT_AT_MS = 13_500

/** The variable that makes a stop never return, in a development build. */
export const LAB_STOP_STUCK_ENV = "LOCALBASE_LAB_STOP_STUCK"

/** A stop that never returns when LOCALBASE_LAB_STOP_STUCK is set, to test the deadline. */
export const labStopStuck: Effect.Effect<void> = Effect.suspend(() =>
  !releaseBuild() && (process.env[LAB_STOP_STUCK_ENV] ?? "") !== "" ? Effect.never : Effect.void
)

/**
 * The kill and give-up timers of a stop, armed when it begins. Acquire this before anything whose
 * last finalizer must be inside the deadline (the usage flush): finalizers run in reverse, so the
 * timers are cleared after it.
 */
export const stopDeadline = Effect.gen(function* () {
  const context = yield* Effect.context<never>()
  const timers: Array<ReturnType<typeof setTimeout>> = []
  yield* Effect.addFinalizer(() => Effect.sync(() => timers.splice(0).forEach(clearTimeout)))
  return {
    arm: (server: Pick<Server, "stopRuns">) => {
      const kill = setTimeout(() => {
        Effect.runForkWith(context)(
          server.stopRuns(1000).pipe(
            Effect.andThen(Effect.sync(killAllBackends)),
            Effect.flatMap((backends) =>
              Effect.logError("The gateway ran out of time to stop, so every backend is being killed.").pipe(
                Effect.annotateLogs({ event: "gateway.stop-deadline", backends })
              )
            )
          )
        )
      }, STOP_KILL_AT_MS)
      const giveUp = setTimeout(() => {
        Effect.runSyncWith(context)(
          Effect.logError("The gateway could not finish stopping in time and is exiting.").pipe(
            Effect.annotateLogs({ event: "gateway.stop-abandoned" })
          )
        )
        process.exit(1)
      }, STOP_EXIT_AT_MS)
      timers.push(kill, giveUp)
    }
  }
})

/** What a stop stops. */
export interface Running {
  readonly server: Pick<Server, "stopping" | "stopRuns" | "stopManagement" | "logHeldBack" | "close">
  readonly llm: Pick<LLM, "stopLoads" | "close">
  readonly media: ReadonlyArray<Pick<Service, "stopLoads" | "close">>
  readonly videoJobs: Pick<VideoManager, "shutdown"> | undefined
  readonly library: Pick<Library, "stopImports">
  readonly listening: Pick<Listening, "shutdown">
  /** The memory pressure monitor and the feed check. */
  readonly monitors: ReadonlyArray<Fiber.Fiber<unknown, unknown>>
}

/** The ordered stop. startedAt is when the stop began, and stuck runs before anything is stopped. */
export const stopInOrder = Effect.fn("gateway.stop")(function* (
  running: Running,
  startedAt: number,
  stuck: Effect.Effect<void>
) {
  const { server, llm, media, videoJobs, library, listening, monitors } = running
  yield* stuck
  // A load in flight goes first: everything below would otherwise wait on it.
  llm.stopLoads()
  for (const s of media) s.stopLoads()
  yield* server.stopRuns(5000) // runs end as interrupted, and their event streams close
  for (const monitor of monitors) yield* Fiber.interrupt(monitor)
  yield* listening.shutdown(Math.max(0, STOP_DRAIN_FOR_MS - (Date.now() - startedAt)))
  if (videoJobs !== undefined) yield* videoJobs.shutdown().pipe(Effect.ignore)
  yield* server.stopManagement(3000) // an accepted install gets a moment, then is interrupted and recorded
  yield* library.stopImports(3000) // what they downloaded stays, to resume
  yield* llm.close()
  for (const s of media) yield* s.close()
  yield* server.logHeldBack()
  yield* server.close()
})
