// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { Effect, Exit, Fiber } from "effect"
import { failure, QueueTimeoutError, type RuntimeFailure } from "../../src/runtime/errors.ts"
import { answer, newQueued, type Queued, waitQueued } from "../../src/runtime/waitqueue.ts"

interface TestLease {
  released: number
}

/** One queued request, and what waiting for its answer does. */
const queued = () => {
  const request: Queued<TestLease, RuntimeFailure> = newQueued("m", "")
  const f = { request, queue: [request], pumps: 0, lease: { released: 0 } }
  const release = (lease: TestLease) => Effect.sync(() => void lease.released++)
  const wait = (deadlineMs: number) => waitQueued(f.queue, request, deadlineMs, () => f.pumps++, release)
  return { ...f, state: () => [f.queue.length, f.pumps, f.lease.released], wait }
}

test("a request past the deadline leaves the queue, and the next one is tried", async () => {
  const f = queued()
  expect(await Effect.runPromise(Effect.flip(f.wait(10)))).toBeInstanceOf(QueueTimeoutError)
  expect(f.state()).toEqual([0, 1, 0])
})

test("a deadline does not cut off a request's own start", async () => {
  const f = queued()
  f.request.dispatching = true
  setTimeout(() => {
    f.queue.shift()
    f.request.lease = f.lease
    answer(f.request, undefined)
  }, 50)
  expect(await Effect.runPromise(f.wait(5))).toBe(f.lease)
  expect(f.state()).toEqual([0, 0, 0])
})

test.each([
  ["before it is granted a lease", false],
  ["after, and gives the lease back", true]
])("a request can be cancelled %s", async (_, granted) => {
  const f = queued()
  if (granted) {
    f.queue.length = 0
    Object.assign(f.request, { done: true, lease: f.lease })
  }
  const fiber = Effect.runFork(f.wait(60_000))
  await Effect.runPromise(Fiber.interrupt(fiber))
  expect(Exit.hasInterrupts(await Effect.runPromise(Fiber.await(fiber)))).toBe(true)
  expect(f.state()).toEqual([0, 1, granted ? 1 : 0])
})

test("a runtime's error reaches the request", async () => {
  const f = queued()
  const want = failure("start failed")
  f.queue.length = 0
  answer(f.request, want)
  expect(await Effect.runPromise(Effect.flip(f.wait(60_000)))).toBe(want)
  expect(f.state()).toEqual([0, 0, 0])
})
