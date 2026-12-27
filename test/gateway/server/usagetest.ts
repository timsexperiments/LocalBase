// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Reads what a gateway made with countUsage has counted. */
import { Effect } from "effect"
import { type Gateway, waitFor } from "../gatewaytest.ts"

const HOUR = 3_600_000

export const usageOf = (g: Gateway, principal = "") => {
  const now = Date.now()
  return Effect.runPromise(
    g.usage!.report({
      from: new Date(now - HOUR),
      to: new Date(now + 2 * HOUR),
      ...(principal === "" ? {} : { principal }),
      group: ["principal", "model", "route"]
    })
  )
}

export const totals = async (g: Gateway, principal = "") => (await usageOf(g, principal)).totals

/** What a request adds to the totals: requests, refused, failed, cancelled. It is counted a moment after its answer. */
export const counted = async (g: Gateway, principal: string, send: () => Promise<unknown>) => {
  const figures = async () => {
    const t = await totals(g, principal)
    return [t.requests, t.refused, t.failed, t.cancelled]
  }
  const before = await figures()
  await send()
  await waitFor(500, async () => (await figures())[0]! > before[0]!)
  await Bun.sleep(30)
  return (await figures()).map((n, i) => n - before[i]!)
}
