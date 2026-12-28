// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** How large to load a model: a smaller load, or one that runs slower, comes before a refusal. */
import { Effect, Result } from "effect"
import type { Controller } from "../memory/controller.ts"
import type { Demand } from "../memory/estimate.ts"
import { PlacementError } from "../placement/placement.ts"
import type { IdleRecovery } from "./recovery.ts"

const TOO_LARGE: ReadonlyArray<string> = ["placement_does_not_fit", "model_too_large"]

/**
 * The first of these loads, largest first, that fits beside the whole reserve once runtime and the
 * idle runtimes have stopped. When none does, the one needing least, which may take part of the
 * reserve; admission still decides whether it can. A load the placement has no room for is passed over.
 */
export const chooseLoad = Effect.fnUntraced(function* <A extends { readonly demand: Demand }, E, R>(
  d: { readonly memory: Controller; readonly recovery?: IdleRecovery | undefined },
  runtime: string,
  loads: readonly [Effect.Effect<A, E, R>, ...ReadonlyArray<Effect.Effect<A, E, R>>]
) {
  const releasing = [runtime, ...(d.recovery?.idleIds(runtime) ?? [])]
  const fits = (load: A) => Effect.isSuccess(d.memory.checkAdmission(load.demand, releasing))
  let least: A | undefined
  let unplaced: E | undefined
  for (const next of loads) {
    const sized = yield* Effect.result(next)
    if (Result.isFailure(sized)) {
      const { failure } = sized
      if (!(failure instanceof PlacementError) || !TOO_LARGE.includes(failure.code)) return yield* Effect.fail(failure)
      unplaced = failure
      continue
    }
    const load = sized.success
    if (yield* fits(load)) return load
    // A smaller context can count for more when only it was measured.
    if (least === undefined || d.memory.projected(load.demand) < d.memory.projected(least.demand)) least = load
  }
  if (least === undefined) return yield* Effect.fail(unplaced!)
  return { ...least, demand: { ...least.demand, tight: true } }
})
