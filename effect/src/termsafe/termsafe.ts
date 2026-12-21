// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Makes text safe to put on a terminal (internal/termsafe). What it returns holds no control
 * character, no format character and no escape sequence: nothing in it can move the cursor, erase or
 * reorder what was printed, or change the terminal's state. What was there is shown as an escape, so
 * a reader can still see it.
 *
 * Go strings are bytes and may hold invalid UTF-8, which shows as `\xNN`. A JavaScript string cannot,
 * so bytes can be passed as a Uint8Array to get the same; in a string, a lone surrogate (what
 * invalid UTF-16 looks like) shows as `\uXXXX`.
 */

const NEEDS_ESCAPE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u

const hex = (n: number, width: number) => n.toString(16).padStart(width, "0")

const escapeCodePoint = (cp: number): string => {
  if (cp === 0x0a) return "\\n"
  if (cp < 0x100) return `\\x${hex(cp, 2)}`
  return `\\u${hex(cp, 4)}`
}

const printableString = (s: string): string => {
  if (!NEEDS_ESCAPE.test(s)) return s
  let out = ""
  for (const ch of s) {
    out += NEEDS_ESCAPE.test(ch) ? escapeCodePoint(ch.codePointAt(0) ?? 0) : ch
  }
  return out
}

/** Decodes UTF-8 as Go's range loop does: each invalid byte stands alone, shown as `\xNN`. */
const printableBytes = (b: Uint8Array): string => {
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let out = ""
  let i = 0
  while (i < b.length) {
    const lead = b[i] ?? 0
    const size =
      lead < 0x80
        ? 1
        : lead >= 0xc2 && lead < 0xe0
          ? 2
          : lead >= 0xe0 && lead < 0xf0
            ? 3
            : lead >= 0xf0 && lead < 0xf5
              ? 4
              : 0
    let ch: string | undefined
    if (size > 0 && i + size <= b.length) {
      try {
        ch = decoder.decode(b.subarray(i, i + size))
      } catch {
        ch = undefined
      }
    }
    if (ch === undefined || ch.length === 0) {
      out += `\\x${hex(lead, 2)}`
      i += 1
      continue
    }
    out += printableString(ch)
    i += size
  }
  return out
}

/**
 * Text from somewhere else made safe to show on a terminal. A control character can move the cursor
 * and erase what was printed, and a format character can reorder it, so each is shown as an escape
 * instead. A newline shows as `\n`. Everything else is unchanged, and text already escaped stays as
 * it is.
 */
export const printable = (s: string | Uint8Array): string =>
  typeof s === "string" ? printableString(s) : printableBytes(s)

/**
 * {@link printable} for a value a person judges by its letters, like an address. A letter from another
 * alphabet can make one address look like another, so anything outside ASCII shows as an escape as
 * well.
 */
export const printableASCII = (s: string | Uint8Array): string => {
  const p = printable(s)
  if (!/[^\x00-\x7f]/.test(p)) return p
  let out = ""
  for (const ch of p) {
    const cp = ch.codePointAt(0) ?? 0
    out += cp <= 0x7f ? ch : cp <= 0xffff ? `\\u${hex(cp, 4)}` : `\\U${hex(cp, 8)}`
  }
  return out
}

const GO_PRINT = /^[\p{L}\p{M}\p{N}\p{P}\p{S} ]$/u
const QUOTE_ESCAPES: Record<string, string> = {
  "\x07": "\\a",
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\v": "\\v",
  "\\": "\\\\",
  '"': '\\"'
}

/**
 * Go's strconv.Quote (what `%q` writes for a string), for messages that must read as Go's do: a
 * double-quoted string in which anything unicode.IsPrint refuses is escaped (`\x01`, ` `,
 * `\U000e0001`). A lone surrogate, which Go cannot have, shows as `\uXXXX`.
 */
export const goQuote = (s: string): string => {
  let out = '"'
  for (const ch of s) {
    const known = QUOTE_ESCAPES[ch]
    if (known !== undefined) {
      out += known
      continue
    }
    if (GO_PRINT.test(ch)) {
      out += ch
      continue
    }
    const cp = ch.codePointAt(0) ?? 0
    out += cp < 0x20 || cp === 0x7f ? `\\x${hex(cp, 2)}` : cp <= 0xffff ? `\\u${hex(cp, 4)}` : `\\U${hex(cp, 8)}`
  }
  return out + '"'
}
