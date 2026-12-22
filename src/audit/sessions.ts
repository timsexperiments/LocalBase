// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Counting sign-outs that failed to end their session. */
import { Effect } from "effect"
import { snapshot } from "../obs/read.ts"

/**
 * Sign-outs whose delete failed since everything was last ended: each left a session valid until it
 * expires. It reads the event log, because the failure was a database write, and counts what the log
 * still holds. A log that can't be read counts nothing.
 */
export const unendedSessions = Effect.fn("audit.unendedSessions")(function* (rootDir: string) {
  const events = yield* snapshot(rootDir, {}, 5000).pipe(Effect.orElseSucceed(() => []))
  let last = ""
  for (const ev of events) {
    if (ev.eventName === "audit.sessions-revoked" && ev.timestamp > last) last = ev.timestamp
  }
  let n = 0
  for (const ev of events) {
    if (ev.timestamp < last) continue
    const name = ev.eventName
    if (name === "auth.session-delete-failed" || name === "local-session.delete-failed") n++
  }
  return n
})
