// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Clearing usage and changing its settings, recorded as the change of whoever asked. */
import { Effect } from "effect"
import { errorText } from "../shared/errors.ts"
import { invalid, type Refused, Unavailable } from "../shared/refusal.ts"
import { InvalidRetention } from "./usage.ts"

export interface Actor {
  readonly kind: string
  readonly id: string
}

export type UsageChange =
  | { readonly action: "clear"; readonly before: Date | undefined }
  | { readonly action: "set-retention"; readonly days: number }
  | { readonly action: "set-recording"; readonly enabled: boolean }

/** What a change writes to. */
export interface UsageSettings {
  clear(before: Date | undefined): Effect.Effect<unknown, unknown>
  setRetention(days: number): Effect.Effect<unknown, unknown>
  setRecording(enabled: boolean): Effect.Effect<unknown, unknown>
  settings(): { readonly recording: boolean; readonly retentionDays: number }
}

/** Clears usage or changes its settings, records who did, and returns the settings as they now are. */
export const changeUsage = Effect.fn("usage.change")(function* (
  usage: UsageSettings,
  change: UsageChange,
  actor: Actor
) {
  const apply =
    change.action === "clear"
      ? usage.clear(change.before)
      : change.action === "set-retention"
        ? usage.setRetention(change.days)
        : usage.setRecording(change.enabled)
  yield* apply.pipe(
    Effect.catch((e) =>
      e instanceof InvalidRetention
        ? Effect.fail<Refused | Unavailable>(invalid(e.message + ".", "days"))
        : Effect.logError("Could not change usage.").pipe(
            Effect.annotateLogs({ event: "usage.change-failed", error: errorText(e) }),
            Effect.andThen(Effect.fail(new Unavailable({ service: "Usage" })))
          )
    )
  )
  yield* Effect.logInfo("Administration change.").pipe(
    Effect.annotateLogs({
      event: "audit.usage-changed",
      action: change.action,
      actor_kind: actor.kind,
      actor_id: actor.id
    })
  )
  const s = usage.settings()
  return {
    cleared: change.action === "clear",
    object: "localbase.usage.settings",
    recording: s.recording,
    retentionDays: s.retentionDays
  }
})
