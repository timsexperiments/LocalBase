// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Whether looking up who a request is failed (internal/auth/lookup.go). A failed lookup says nothing
 * about the credential, and whatever answers the request has to know that.
 */
import { Context, Effect } from "effect"

interface State {
  failed: boolean
}

/** A request's lookup state: give each request its own with {@link withLookupState}. */
export const LookupState: Context.Reference<State | undefined> = Context.Reference<State | undefined>(
  "auth/LookupState",
  { defaultValue: () => undefined }
)

/** Runs effect with somewhere to say that looking up who it is failed. */
export const withLookupState = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, LookupState, { failed: false })

/** Records that a key, session or policy couldn't be read for this request. */
export const markLookupFailed: Effect.Effect<void> = Effect.map(LookupState, (s) => {
  if (s !== undefined) s.failed = true
})

/** Whether markLookupFailed ran for this request. */
export const lookupFailed: Effect.Effect<boolean> = Effect.map(LookupState, (s) => s?.failed ?? false)
