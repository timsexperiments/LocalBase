// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * How a detached run follows its inner request: queued, admitted, then finished with the
 * inference's terminal source. Ordinary requests have no hooks.
 */
import { Context, Effect } from "effect"

export interface RunHooks {
  readonly queued?: Effect.Effect<void> | undefined
  readonly admitted?: Effect.Effect<void> | undefined
  readonly finished?: ((source: string) => Effect.Effect<void>) | undefined
}

export const CurrentRunHooks: Context.Reference<RunHooks | undefined> = Context.Reference<RunHooks | undefined>(
  "localbase/gateway/httpx/RunHooks",
  { defaultValue: () => undefined }
)

/** Runs effect with hooks as its run's. */
export const withRunHooks =
  (hooks: RunHooks) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.provideService(effect, CurrentRunHooks, hooks)

export const queue: Effect.Effect<void> = Effect.flatMap(CurrentRunHooks, (h) => h?.queued ?? Effect.void)

export const admit: Effect.Effect<void> = Effect.flatMap(CurrentRunHooks, (h) => h?.admitted ?? Effect.void)

export const finish = (source: string): Effect.Effect<void> =>
  Effect.flatMap(CurrentRunHooks, (h) => h?.finished?.(source) ?? Effect.void)
