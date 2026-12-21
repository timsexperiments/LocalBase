// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/runtime waitqueue_test.go: a runtime's FIFO of waiting requests.
import { expect, test } from "bun:test"
import { Effect, Exit, Fiber } from "effect"
import { failure, QueueTimeoutError, type RuntimeFailure } from "../../src/runtime/errors.ts"
import { answer, newQueued, type Queued, removeQueued, waitQueued } from "../../src/runtime/waitqueue.ts"

interface TestLease {
  released: number
}

const queueOf = (w: Queued<TestLease, RuntimeFailure>) => ({ q: [w], pumps: { n: 0 } })
const noRelease = () => Effect.sync(() => expect("released").toBe("not released"))

test("TestAWaiterPastTheDeadlineLeavesTheQueue", async () => {
  const w = newQueued<TestLease, RuntimeFailure>("m", "")
  const { q, pumps } = queueOf(w)
  const r = await Effect.runPromise(Effect.result(waitQueued(q, w, 10, () => pumps.n++, noRelease)))
  expect(r._tag === "Failure" && r.failure).toBeInstanceOf(QueueTimeoutError)
  expect([q.length, pumps.n]).toEqual([0, 1])
})

test("TestADeadlineDoesNotCutOffARequestsOwnStart", async () => {
  const w = newQueued<TestLease, RuntimeFailure>("m", "")
  const { q, pumps } = queueOf(w)
  w.dispatching = true
  const lease: TestLease = { released: 0 }
  setTimeout(() => {
    // well past the deadline
    q.shift()
    w.lease = lease
    answer(w, undefined)
  }, 50)
  const got = await Effect.runPromise(waitQueued(q, w, 5, () => pumps.n++, noRelease))
  expect(got).toBe(lease)
  expect(pumps.n).toBe(0)
})

test("TestACancelledRequestGivesBackALeaseItWasGranted", async () => {
  for (const granted of [false, true]) {
    const w = newQueued<TestLease, RuntimeFailure>("m", "")
    const { q, pumps } = queueOf(w)
    const lease: TestLease = { released: 0 }
    if (granted) {
      // Granted, its answer not yet read.
      q.length = 0
      w.done = true
      w.lease = lease
    }
    const fiber = Effect.runFork(
      waitQueued(
        q,
        w,
        60_000,
        () => pumps.n++,
        (l) => Effect.sync(() => l.released++)
      )
    )
    await Effect.runPromise(Fiber.interrupt(fiber))
    const exit = await Effect.runPromise(Fiber.await(fiber))
    expect([granted, Exit.hasInterrupts(exit), q.length, pumps.n, lease.released]).toEqual([
      granted,
      true,
      0,
      1,
      granted ? 1 : 0
    ])
  }
})

test("TestARuntimesErrorReachesTheRequest", async () => {
  const w = newQueued<TestLease, RuntimeFailure>("m", "")
  const { q, pumps } = queueOf(w)
  const want = failure("start failed")
  q.length = 0
  answer(w, want)
  const r = await Effect.runPromise(Effect.result(waitQueued(q, w, 60_000, () => pumps.n++, noRelease)))
  expect(r._tag === "Failure" && r.failure).toBe(want)
  expect(pumps.n).toBe(0)
})

test("TestRemoveDropsOnlyTheWaiterNamed", () => {
  const [a, b, c] = ["a", "b", "c"].map((m) => newQueued<TestLease, RuntimeFailure>(m, ""))
  const q = [a!, b!, c!]
  removeQueued(q, b!)
  removeQueued(q, b!) // no longer there: nothing happens
  expect(q).toEqual([a!, c!])
})
