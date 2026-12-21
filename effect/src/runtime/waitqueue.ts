// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A runtime's FIFO of waiting requests (internal/runtime/waitqueue.go): the LLM's, granted a Lease,
 * or a service's, granted a ServiceLease. Every change happens in synchronous code, so the
 * bookkeeping is atomic on the JS thread; Go's mutex has no counterpart.
 */
import { Deferred, Effect, Exit } from "effect"
import { QueueTimeoutError } from "./errors.ts"

export interface Queued<L, E> {
  readonly model: string
  readonly key: string
  /** Completed once: with nothing (the lease is in `lease`) or with the runtime's error. */
  readonly ready: Deferred.Deferred<void, E>
  lease: L | undefined
  done: boolean
  /** Its own backend start is running: the start has its own budget, the queue deadline no longer applies. */
  dispatching: boolean
  /** When the request left the queue (epoch ms; 0 = not yet): granted, or its own switch began. */
  dispatched: number
}

export const newQueued = <L, E>(model: string, key: string): Queued<L, E> => ({
  model,
  key,
  ready: Deferred.makeUnsafe<void, E>(),
  lease: undefined,
  done: false,
  dispatching: false,
  dispatched: 0
})

/** Drops w if it is still queued. */
export const removeQueued = <L, E>(q: Array<Queued<L, E>>, w: Queued<L, E>): void => {
  const i = q.indexOf(w)
  if (i >= 0) q.splice(i, 1)
}

/** Answers w: done, its lease (if any) already set, and its waiter woken. */
export const answer = <L, E>(w: Queued<L, E>, err: E | undefined): void => {
  w.done = true
  Deferred.doneUnsafe(w.ready, err === undefined ? Exit.void : Exit.fail(err))
}

/**
 * Waits for w's answer: a lease, an error from the runtime, the request's own interruption, or the
 * queue deadline. An interrupted request gives back a lease it was already granted. The deadline
 * doesn't apply once w's own backend start is running, or once it has its answer. pump runs after w
 * leaves the queue, so the next request can go.
 */
export const waitQueued = <L, E>(
  q: Array<Queued<L, E>>,
  w: Queued<L, E>,
  timeoutMs: number,
  pump: () => void,
  release: (lease: L) => Effect.Effect<void>
): Effect.Effect<L, E | QueueTimeoutError> =>
  Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs
    while (true) {
      const left = deadline - Date.now()
      const answered =
        left > 0
          ? yield* Deferred.await(w.ready).pipe(
              Effect.as(true),
              Effect.timeoutOrElse({ duration: left, orElse: () => Effect.succeed(false) })
            )
          : Deferred.isDoneUnsafe(w.ready)
            ? yield* Deferred.await(w.ready).pipe(Effect.as(true))
            : false
      if (answered) return w.lease as L // granted: answer sets the lease first
      if (w.dispatching || w.done) {
        // Its own backend start is not limited by the queue deadline.
        yield* Deferred.await(w.ready)
        return w.lease as L
      }
      removeQueued(q, w)
      pump()
      return yield* new QueueTimeoutError()
    }
  }).pipe(
    Effect.onInterrupt(() =>
      Effect.suspend(() => {
        const granted = w.done && w.lease !== undefined
        removeQueued(q, w)
        pump()
        return granted ? release(w.lease as L) : Effect.void
      })
    )
  )
