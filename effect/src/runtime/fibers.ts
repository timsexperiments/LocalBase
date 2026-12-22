// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { type Context, Effect, Fiber } from "effect"
import type { ChildProcessSpawner } from "effect/process"

type Spawner = ChildProcessSpawner.ChildProcessSpawner

/** Background fibers that a runtime's close waits for. */
export class Fibers {
  private readonly running = new Set<Fiber.Fiber<unknown, unknown>>()

  constructor(private readonly context: Context.Context<Spawner>) {}

  fork(effect: Effect.Effect<unknown, unknown, Spawner>): void {
    const fiber = Effect.runForkWith(this.context)(effect)
    this.running.add(fiber)
    fiber.addObserver(() => this.running.delete(fiber))
  }

  readonly await: Effect.Effect<void> = Effect.suspend(() =>
    this.running.size === 0 ? Effect.void : Effect.asVoid(Fiber.awaitAll([...this.running]))
  )
}
