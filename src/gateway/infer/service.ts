// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What the inference routes' listings report when a read failed. */
import { Effect } from "effect"
import type { ReadError } from "../../store/errors.ts"
import { sqliteMessage } from "../../store/sqlite.ts"

/**
 * Says a listing is missing something without changing what a client parses: a warning header and an
 * error event naming each step.
 */
export const reportReads = (problems: ReadonlyArray<ReadError>): Effect.Effect<Record<string, string>> =>
  Effect.gen(function* () {
    const kinds = [...new Set(problems.map((p) => p.kind))]
    for (const p of problems) {
      yield* Effect.logError("A listing is missing something it couldn't read.").pipe(
        Effect.annotateLogs({ event: "models.read-failed", step: p.step, error: sqliteMessage(p.cause) })
      )
    }
    return kinds.length > 0 ? { "x-localbase-warning": kinds.join(", ") } : {}
  })
