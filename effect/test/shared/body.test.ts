// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { BodyTooLargeError, readBounded } from "../../src/shared/body.ts"

test("a body over the limit is refused and the rest is cancelled", async () => {
  let pulled = 0
  let cancelled = false
  const endless = new ReadableStream<Uint8Array>({
    pull(c) {
      pulled++
      c.enqueue(new Uint8Array(1000))
    },
    cancel() {
      cancelled = true
    }
  })
  const error = await Effect.runPromise(Effect.flip(readBounded(new Response(endless), 2500)))
  expect(error).toBeInstanceOf(BodyTooLargeError)
  expect(pulled).toBeLessThan(10)
  expect(cancelled).toBe(true)
})
