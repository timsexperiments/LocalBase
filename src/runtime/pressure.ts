// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Stops runtimes under host memory pressure, sampled every 2 s without overlap. While constrained,
 * idle runtimes stop (requests in flight and queued work keep theirs); if nothing was idle on a fresh
 * sample outside the reclaim grace, video jobs fail. On critical, video jobs fail, queued work is
 * rejected and every runtime stops.
 */
import { Effect, Schedule, Semaphore } from "effect"
import type { Controller, Transition } from "../memory/controller.ts"
import { Group } from "../obs/handler.ts"
import { memoryEmergency, type RuntimeFailure } from "./errors.ts"

export const PRESSURE_POLL_INTERVAL_MS = 2000

/** What the monitor acts on: the runtimes recovery knows (IdleRecovery). */
export interface PressureTarget {
  /** Stops every running, idle runtime and returns how many. */
  evictIdle(): Effect.Effect<number>
  /** Rejects queued work with reason and stops every runtime. */
  evictAll(reason: RuntimeFailure): Effect.Effect<void>
  /** Whether a memory eviction happened within the settle timeout. */
  withinReclaimGrace(): boolean
}

export class PressureMonitor {
  /** Fails active video jobs. */
  failVideo: Effect.Effect<void> | undefined
  /** The last applied state. */
  private last = "healthy"
  /** The latest sample's transition. */
  lastTransition: Transition | undefined
  private readonly lock = Semaphore.makeUnsafe(1)

  constructor(
    private readonly memory: Controller,
    private readonly target: PressureTarget
  ) {}

  /** Takes one sample and applies it; samples never overlap. */
  readonly poll: Effect.Effect<void> = Effect.suspend(() =>
    this.lock.withPermit(
      Effect.gen({ self: this }, function* () {
        const t = yield* this.memory.poll()
        this.lastTransition = t
        const previous = this.last
        const changed = previous !== t.state
        if (t.state === "constrained" || (t.state === "critical" && changed)) yield* this.applyElevated(t)
        if (changed) {
          this.last = t.state
          yield* report(previous, t.state)
        }
      })
    )
  )

  /** Polls at once and then every interval, until interrupted. */
  run(intervalMs = PRESSURE_POLL_INTERVAL_MS): Effect.Effect<void> {
    return this.poll.pipe(Effect.repeat(Schedule.spaced(intervalMs)), Effect.asVoid)
  }

  private applyElevated(t: Transition): Effect.Effect<void> {
    const self = this
    return Effect.gen(function* () {
      if (t.state === "constrained") {
        const n = yield* self.target.evictIdle()
        if (n === 0 && t.normalSamples === 0 && !self.target.withinReclaimGrace()) yield* self.doFailVideo()
      } else if (t.state === "critical") {
        yield* self.doFailVideo()
        yield* self.target.evictAll(memoryEmergency())
      }
    })
  }

  private doFailVideo(): Effect.Effect<void> {
    return this.failVideo ?? Effect.void
  }
}

const report = (previous: string, current: string) => {
  const log = current === "healthy" ? Effect.logInfo : current === "critical" ? Effect.logError : Effect.logWarning
  return log("Runtime memory pressure changed.").pipe(
    Effect.annotateLogs({
      event: "runtime.memory-pressure-changed",
      category: "runtime",
      component: "memory-safety",
      runtime: "gateway",
      attributes: new Group([
        ["previous_state", previous],
        ["current_state", current]
      ])
    })
  )
}
