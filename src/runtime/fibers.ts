// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Effect, type Fiber, FiberSet, Option, Scope } from "effect"
import type { ChildProcessSpawner } from "effect/process"

type Spawner = ChildProcessSpawner.ChildProcessSpawner

/** A runtime's background fibers. Closing the scope they belong to interrupts them. */
export interface Fibers {
  readonly fork: (effect: Effect.Effect<unknown, unknown, Spawner>) => Fiber.Fiber<unknown, unknown>
  /** Completes once none is running. */
  readonly await: Effect.Effect<void>
}

const makeFibers = Effect.fnUntraced(function* (scope: Scope.Scope) {
  const set = yield* FiberSet.make<unknown, unknown>().pipe(Scope.provide(scope))
  const run = yield* FiberSet.runtime(set)<Spawner>()
  return { fork: (effect) => run(effect), await: FiberSet.awaitEmpty(set) } satisfies Fibers
})

/**
 * Builds a runtime that owns its background fibers. When the caller has a scope, closing it closes
 * the runtime and then interrupts whatever is still running.
 */
export const scopedRuntime = <A extends { close(): Effect.Effect<void> }, N extends string>(
  names: ReadonlyArray<N>,
  build: (fibers: Readonly<Record<N, Fibers>>) => A
): Effect.Effect<A, never, Spawner> =>
  Effect.gen(function* () {
    const parent = yield* Effect.serviceOption(Scope.Scope)
    const scope = Option.isSome(parent)
      ? yield* Scope.fork(parent.value, "sequential")
      : yield* Scope.make("sequential")
    const fibers = {} as Record<N, Fibers>
    for (const name of names) fibers[name] = yield* makeFibers(scope)
    const runtime = build(fibers)
    if (Option.isSome(parent)) yield* Scope.addFinalizer(scope, runtime.close())
    return runtime
  })
