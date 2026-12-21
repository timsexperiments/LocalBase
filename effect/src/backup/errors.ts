// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The backup unit's errors (internal/backup's Refused, and the wrapped failures Go makes with
 * fmt.Errorf), and a small fmt.Sprintf for the refusals, which quote what a file says.
 */
import { Data } from "effect"
import { sqliteMessage } from "../store/sqlite.ts"
import { goQuote, printable } from "../termsafe/termsafe.ts"

/** A backup or a target that restore will not use. Nothing has changed. */
export class Refused extends Data.TaggedError("Refused")<{ readonly why: string }> {
  override get message(): string {
    return this.why
  }
}

/**
 * Any other failure, with Go's words: "reading the settings: database is locked", say. cause keeps the
 * error it wraps, so that a busy database is still found as one.
 */
export class BackupError extends Data.TaggedError("BackupError")<{ readonly text: string; readonly cause?: unknown }> {
  override get message(): string {
    return this.text
  }
}

/** What an error says, as Go's err.Error(): SQLite's own words for a SQL failure. */
export const messageOf = (e: unknown): string => {
  if (e instanceof Refused || e instanceof BackupError) return e.message
  if (typeof e === "object" && e !== null && "_tag" in e && e._tag === "SqlError") return sqliteMessage(e)
  if (e instanceof Error) return e.message
  if (typeof e === "object" && e !== null && "message" in e && typeof e.message === "string") return e.message
  return String(e)
}

/** fmt.Errorf("prefix: %w", cause). */
export const wrap =
  (prefix: string) =>
  (cause: unknown): BackupError =>
    new BackupError({ text: prefix + ": " + messageOf(cause), cause })

/** errors.New(text), or fmt.Errorf with a cause kept. */
export const failure = (text: string, cause?: unknown): BackupError =>
  cause === undefined ? new BackupError({ text }) : new BackupError({ text, cause })

/** Whether e is, or wraps, a Refused. */
export const asRefused = (e: unknown): Refused | undefined => {
  const seen = new Set<unknown>()
  let x: unknown = e
  while (typeof x === "object" && x !== null && !seen.has(x)) {
    seen.add(x)
    if (x instanceof Refused) return x
    x = "cause" in x ? x.cause : undefined
  }
  return undefined
}

/**
 * fmt.Sprintf for the verbs this unit uses: %s and %v (an error by its message), %q (strconv.Quote),
 * %d, and %%.
 */
export const sprintf = (format: string, ...args: ReadonlyArray<unknown>): string => {
  let i = 0
  return format.replace(/%([svqd%])/g, (_, verb: string) => {
    if (verb === "%") return "%"
    const a = args[i++]
    const text =
      typeof a === "string" ? a : a instanceof Error || (typeof a === "object" && a !== null) ? messageOf(a) : String(a)
    return verb === "q" ? goQuote(text) : text
  })
}

/** refuse says why. A refusal can quote what's in the file, so what it quotes can't act on a terminal. */
export const refuse = (format: string, ...args: ReadonlyArray<unknown>): Refused =>
  new Refused({
    why: sprintf(
      format,
      ...args.map((a) =>
        a === undefined || a === null
          ? "<nil>"
          : typeof a === "string"
            ? printable(a)
            : typeof a === "number" || typeof a === "bigint"
              ? a
              : printable(messageOf(a))
      )
    )
  })
