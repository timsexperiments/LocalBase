// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A long step says that it still runs, until it ends. */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { whileWaiting } from "../../src/shared/waiting.ts"

test("says what it waits for until the step ends, however it ends", async () => {
  const said: Array<string> = []
  let twice = () => {}
  const enough = new Promise<void>((resolve) => (twice = resolve))
  const say = (line: string) => {
    if (said.push(line) === 2) twice()
  }
  const step = Effect.andThen(
    Effect.promise(() => enough),
    Effect.fail("why")
  )
  expect(await Effect.runPromise(Effect.flip(whileWaiting(say, "the service to stop", step, 0.01)))).toBe("why")
  expect(said[0]).toBe("Still waiting for the service to stop (0.01 seconds).")
  const count = said.length
  await Bun.sleep(50)
  expect(said.length).toBe(count)
  expect(await Effect.runPromise(whileWaiting(say, "nothing", Effect.succeed(1)))).toBe(1)
  expect(said.length).toBe(count)
})
