// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** How large to load a model: a smaller load, or one that runs slower, comes before a refusal. */
import { Effect } from "effect"
import type { Controller } from "../memory/controller.ts"
import type { Demand } from "../memory/estimate.ts"
import type { IdleRecovery } from "./recovery.ts"

/**
 * The first of these loads, largest first, that fits beside the whole reserve once runtime and the
 * idle runtimes have stopped. When none does, the smallest, which may take part of the reserve;
 * admission still decides whether it can.
 */
export const chooseLoad = Effect.fnUntraced(function* <A extends { readonly demand: Demand }, E, R>(
  d: { readonly memory: Controller; readonly recovery?: IdleRecovery | undefined },
  runtime: string,
  loads: readonly [Effect.Effect<A, E, R>, ...ReadonlyArray<Effect.Effect<A, E, R>>]
) {
  const releasing = [runtime, ...(d.recovery?.idleIds(runtime) ?? [])]
  const fits = (load: A) => Effect.isSuccess(d.memory.checkAdmission(load.demand, releasing))
  const [largest, ...smaller] = loads
  let load = yield* largest
  if (yield* fits(load)) return load
  for (const next of smaller) {
    load = yield* next
    if (yield* fits(load)) return load
  }
  return { ...load, demand: { ...load.demand, tight: true } }
})
