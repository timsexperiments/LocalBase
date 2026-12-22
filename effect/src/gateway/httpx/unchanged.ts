// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A change that changes nothing writes no audit line; a refusal is always audited. The audit
 * middleware gives each request a note, which the handler marks when it left everything as it was.
 */
import { Context, Effect } from "effect"

interface Note {
  unchanged: boolean
}

const ChangeNote: Context.Reference<Note | undefined> = Context.Reference<Note | undefined>(
  "localbase/gateway/httpx/ChangeNote",
  { defaultValue: () => undefined }
)

/** Runs effect with a fresh note, and returns its value and whether the note was marked. */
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
