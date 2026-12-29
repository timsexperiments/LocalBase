// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Saying that a long step still runs. */
import { Effect, Fiber } from "effect"

/** Runs effect, and says every ten seconds what it is still waiting for. */
export const whileWaiting = <A, E, R>(
  say: (line: string) => void,
  what: string,
  effect: Effect.Effect<A, E, R>,
  everySeconds = 10
): Effect.Effect<A, E, R> => {
  const ticks = Effect.gen(function* () {
    for (let n = 1; ; n++) {
      yield* Effect.sleep(everySeconds * 1000)
      say(`Still waiting for ${what} (${n * everySeconds} seconds).`)
    }
  })
  return Effect.acquireUseRelease(
    Effect.forkDetach(ticks),
    () => effect,
    (fiber) => Fiber.interrupt(fiber)
  )
}
