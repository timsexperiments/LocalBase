// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A runtime's FIFO of waiting requests. Every change to it happens in synchronous code, so the
 * bookkeeping needs no lock.
 */
import { Clock, Deferred, Effect, Exit, type Tracer } from "effect"
import { QueueTimeoutError } from "./errors.ts"

export interface Queued<L, E> {
  readonly model: string
  readonly key: string
  /** When the request came (epoch ms). */
  readonly arrived: number
  /** The span of the request, which a switch it triggers belongs to. */
  readonly requester: Tracer.AnySpan | undefined
  /** Ends the timing of its wait, if it had to wait. */
  stopWaiting: () => void
  /** Completed once: with nothing (the lease is in `lease`) or with the runtime's error. */
  readonly ready: Deferred.Deferred<void, E>
  lease: L | undefined
  done: boolean
  /** Its own backend start is running: the start has its own budget, so the queue deadline is off. */
  dispatching: boolean
  /** When the request left the queue (epoch ms; 0 = not yet): granted, or its own switch began. */
  dispatched: number
}

export const newQueued = <L, E>(
  model: string,
  key: string,
  arrived = Date.now(),
  requester?: Tracer.AnySpan
): Queued<L, E> => ({
  model,
  key,
  arrived,
  requester,
  stopWaiting: () => {},
  ready: Deferred.makeUnsafe<void, E>(),
  lease: undefined,
  done: false,
  dispatching: false,
  dispatched: 0
})

export const removeQueued = <L, E>(q: Array<Queued<L, E>>, w: Queued<L, E>): void => {
  const i = q.indexOf(w)
  if (i >= 0) q.splice(i, 1)
  w.stopWaiting()
}

/** Times w's wait with a span, until it leaves the queue or its own switch begins. */
export const timeWait = <L, E>(w: Queued<L, E>, makeSpan: Effect.Effect<Tracer.Span>): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (w.done || w.dispatching) return Effect.void
    return Effect.flatMap(makeSpan, (span) =>
      Clock.clockWith((clock) =>
        Effect.sync(() => {
          w.stopWaiting = () => span.end(clock.currentTimeNanosUnsafe(), Exit.void)
          if (w.done || w.dispatching) w.stopWaiting()
        })
      )
    )
  })

/** Wakes w's waiter. A lease, if any, must be set first. */
export const answer = <L, E>(w: Queued<L, E>, err: E | undefined): void => {
  w.done = true
  Deferred.doneUnsafe(w.ready, err === undefined ? Exit.void : Exit.fail(err))
}

/**
 * Waits for w's lease, a runtime error or the queue deadline. An interrupted request gives back a
 * lease it was already granted. `pump` runs after w leaves the queue, so the next request can go, and
 * `begin` as the wait begins.
 */
export const waitQueued = <L, E>(
  q: Array<Queued<L, E>>,
  w: Queued<L, E>,
  timeoutMs: number,
  pump: () => void,
  release: (lease: L) => Effect.Effect<void>,
  begin: Effect.Effect<void> = Effect.void
): Effect.Effect<L, E | QueueTimeoutError> =>
  Effect.gen(function* () {
    yield* begin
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
      if (answered) return w.lease as L
      if (w.dispatching || w.done) {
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
