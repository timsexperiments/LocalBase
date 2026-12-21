// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The life of a model switch: Go's context.WithCancelCause. An eviction, an emergency stop or a
 * shutdown ends it with a cause; whatever the switch is waiting on (a download, the gate, a
 * health check, the memory settle) then ends with that cause.
 */
import { Deferred, Effect, Exit } from "effect"
import type { RuntimeFailure } from "./errors.ts"

export class Life {
  /** Why it ended; undefined while it lives. */
  cause: RuntimeFailure | undefined
  readonly ended = Deferred.makeUnsafe<void>()

  /** Ends the life with cause, unless it has ended already (the first cause stays). */
  cancel(cause: RuntimeFailure): void {
    if (this.cause !== undefined) return
    this.cause = cause
    Deferred.doneUnsafe(this.ended, Exit.void)
  }

  /** ctx.Err() != nil. */
  get done(): boolean {
    return this.cause !== undefined
  }

  /** Runs effect until it ends or the life does; then it fails with the life's cause. */
  bound<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | RuntimeFailure, R> {
    const self = this
    return Effect.raceFirst(
      effect,
      Deferred.await(this.ended).pipe(Effect.flatMap(() => Effect.fail(self.cause as RuntimeFailure)))
    )
  }

  /** Sleeps ms, or less if the life ends. */
  sleep(ms: number): Effect.Effect<void> {
    return Effect.raceFirst(Effect.sleep(ms), Deferred.await(this.ended))
  }

  /** A life that never ends (context.Background). */
  static background(): Life {
    return new Life()
  }
}
