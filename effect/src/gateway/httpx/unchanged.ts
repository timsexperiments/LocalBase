// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A change that changes nothing writes no audit line; a refusal is always audited
 * (internal/gateway/httpx/unchanged.go). The audit middleware gives each request a note the handler
 * can mark; the handler marks it when its change left everything as it was (a disable of what was
 * already off, a save of what was already saved).
 */
import { Context, Effect } from "effect"

interface Note {
  unchanged: boolean
}

const ChangeNote: Context.Reference<Note | undefined> = Context.Reference<Note | undefined>(
  "localbase/gateway/httpx/ChangeNote",
  { defaultValue: () => undefined }
)

/** Runs effect with a fresh note (WithChangeNote), and returns what it came to and whether it was marked. */
export const withChangeNote = <A, E, R>(
  effect: Effect.Effect<A, E, R>
): Effect.Effect<{ readonly value: A; readonly unchanged: boolean }, E, R> => {
  const note: Note = { unchanged: false }
  return Effect.map(Effect.provideService(effect, ChangeNote, note), (value) => ({ value, unchanged: note.unchanged }))
}

/** Marks the request's change as having changed nothing. Without a note (a route that isn't audited) it does nothing. */
export const unchanged: Effect.Effect<void> = Effect.map(ChangeNote, (n) => {
  if (n !== undefined) n.unchanged = true
})
