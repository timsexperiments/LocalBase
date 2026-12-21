// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * How a run's inner request progresses (internal/gateway/httpx/hooks.go): queue() before admission (a
 * queued run holds no memory admission), admit() once admitted, finish() with the inference's
 * terminal source. Ordinary requests have none, and the calls do nothing.
 */
import { Context, Effect } from "effect"

export interface RunHooks {
  readonly queued?: (() => void) | undefined
  readonly admitted?: (() => void) | undefined
  readonly finished?: ((source: string) => void) | undefined
}

/** The request's run hooks (RunHooksKey). */
export const CurrentRunHooks: Context.Reference<RunHooks | undefined> = Context.Reference<RunHooks | undefined>(
  "localbase/gateway/httpx/RunHooks",
  { defaultValue: () => undefined }
)

/** Runs effect with hooks as its run's. */
export const withRunHooks =
  (hooks: RunHooks) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.provideService(effect, CurrentRunHooks, hooks)

export const queue: Effect.Effect<void> = Effect.map(CurrentRunHooks, (h) => h?.queued?.())

export const admit: Effect.Effect<void> = Effect.map(CurrentRunHooks, (h) => h?.admitted?.())

export const finish = (source: string): Effect.Effect<void> => Effect.map(CurrentRunHooks, (h) => h?.finished?.(source))
