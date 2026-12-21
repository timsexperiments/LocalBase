// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a person sees of a value or an error (internal/cli/printable.go). A value from somewhere else
 * is escaped wherever it is printed, so it can't move the cursor, erase a line or fake one; the
 * program's own text around it isn't.
 */
import { Data } from "effect"
import { stripAnsi } from "../obs/event.ts"
import { printable } from "../termsafe/termsafe.ts"

/**
 * Text whose line breaks are real, for a document this program encoded itself, like JSON or TOML,
 * where a line break in a value is already written out. Each line is still escaped.
 */
export class Lines {
  constructor(readonly text: string) {}
  printable(): string {
    return this.text
      .split("\n")
      .map((l) => printable(l))
      .join("\n")
  }
}

/**
 * An error written by this program with line breaks of its own, and any value in it already
 * escaped. Other errors print as one line.
 */
export class TextError extends Data.TaggedError("TextError")<{ readonly text: string }> {
  override get message() {
    return this.text
  }
}

/** An error's text, as Go's err.Error(). */
export const errorText = (e: unknown): string =>
  e instanceof Error ? e.message : typeof e === "string" ? e : e === undefined || e === null ? "<nil>" : String(e)

/** errors.As: the first error in e's chain (through `cause` and `err`) that is a T. */
export const findError = <T>(e: unknown, is: (x: unknown) => x is T): T | undefined => {
  const seen = new Set<unknown>()
  let cur: unknown = e
  while (cur !== undefined && cur !== null && !seen.has(cur)) {
    if (is(cur)) return cur
    seen.add(cur)
    if (typeof cur !== "object") return undefined
    const next: unknown = "err" in cur ? cur.err : "cause" in cur ? cur.cause : undefined
    cur = next
  }
  return undefined
}

const isNumberLike = (v: unknown) => typeof v === "number" || typeof v === "bigint" || typeof v === "boolean"

/** Go's %v of a value, before escaping. */
const goFormat = (v: unknown): string => {
  if (v === undefined || v === null) return "<nil>"
  if (typeof v === "string") return v
  if (isNumberLike(v)) return String(v)
  if (v instanceof Lines) return v.text
  if (v instanceof Error) return v.message
  if (v instanceof Uint8Array) return new TextDecoder().decode(v)
  if (Array.isArray(v)) return "[" + v.map(goFormat).join(" ") + "]"
  if (typeof v === "object") {
    const proto: unknown = Object.getPrototypeOf(v)
    if (proto === Object.prototype || proto === null) {
      const o = v as Record<string, unknown> // a plain record
      return (
        "map[" +
        Object.keys(o)
          .sort()
          .map((k) => `${k}:${goFormat(o[k])}`)
          .join(" ") +
        "]"
      )
    }
  }
  return String(v)
}

/** A value as Info, Error and Out show it: escaped, except numbers and {@link Lines}' line breaks. */
export const shownValue = (v: unknown): string => {
  if (v === undefined || v === null || isNumberLike(v)) return goFormat(v)
  if (v instanceof Lines) return v.printable()
  if (v instanceof Uint8Array) return printable(v)
  if (Array.isArray(v) && v.every(isNumberLike)) return goFormat(v) // numbers, for a verb like %d
  return printable(goFormat(v))
}

/** A template whose values are escaped and whose own text isn't. */
export const shown = (strings: TemplateStringsArray, values: ReadonlyArray<unknown>): string => {
  let out = strings[0] ?? ""
  for (let i = 0; i < values.length; i++) out += shownValue(values[i]) + (strings[i + 1] ?? "")
  return out
}

/**
 * What a person sees for err. raw is its text, and redacted what redaction left of it. Redaction
 * removes one kind of escape sequence before anything else, and a path holding one would then look
 * like a different path, so if that's all it did, raw is shown, escaped. If it did more, there was a
 * secret or too much text, and what's shown is what it left. Lines are kept only where they're still
 * this program's own.
 */
export const shownMessage = (err: unknown, raw: string, redacted: string): string => {
  const message = stripAnsi(raw) === redacted ? raw : redacted
  const text = findError(err, (x): x is TextError => x instanceof TextError)
  if (text !== undefined) {
    const i = message.indexOf(text.text)
    if (i >= 0) {
      return printable(message.slice(0, i)) + text.text + printable(message.slice(i + text.text.length))
    }
  }
  return printable(message)
}
