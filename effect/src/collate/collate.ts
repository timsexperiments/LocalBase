// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Orders strings like JavaScript's String.localeCompare with the ICU root collation, which
 * TypeScript LocalBase used for sorting names (internal/collate). ASCII follows the exact root order
 * (punctuation is not ignorable, then symbols, digits, letters with lowercase first); other
 * characters fall back to letters after digits, by code point.
 *
 * This is the Go build's table rather than `localeCompare`, so both builds sort the same whatever
 * ICU the runtime carries.
 */

/** The root collation order of printable ASCII, as Bun sorts it. */
export const ORDER = ` _-,;:!?.'"()[]{}@*/\\&#%\`^+<=>|~$0123456789aAbBcCdDeEfFgGhHiIjJkKlLmMnNoOpPqQrRsStTuUvVwWxXyYzZ`

const primary = new Array<number>(128).fill(-1)
const tertiary = new Array<number>(128).fill(0)
for (let i = 0; i < ORDER.length; i++) {
  const c = ORDER.charCodeAt(i)
  if (c >= 65 && c <= 90) {
    primary[c] = primary[c + 32] ?? -1
    tertiary[c] = 1
    continue
  }
  primary[c] = i
}

const LETTER = /^\p{L}$/u
const DIGIT = /^\p{Nd}$/u

const weight = (cp: number): readonly [number, number] => {
  const p = cp < 128 ? (primary[cp] ?? -1) : -1
  if (p >= 0) return [p, tertiary[cp] ?? 0]
  const ch = String.fromCodePoint(cp)
  if (LETTER.test(ch)) {
    const lower = ch.toLowerCase().codePointAt(0) ?? cp
    return [1000 + lower, lower !== cp ? 1 : 0]
  }
  if (DIGIT.test(ch)) return [900, 0]
  return [0, 0]
}

const codePoints = (s: string): Array<number> => Array.from(s, (c) => c.codePointAt(0) ?? 0)

const compareAt = (a: string, b: string, tert: boolean): number => {
  const ra = codePoints(a)
  const rb = codePoints(b)
  for (let i = 0; i < ra.length && i < rb.length; i++) {
    const [pa, ta] = weight(ra[i] ?? 0)
    const [pb, tb] = weight(rb[i] ?? 0)
    const d = tert ? ta - tb : pa - pb
    if (d !== 0) return d
  }
  return ra.length - rb.length
}

/** A negative, zero or positive number, like localeCompare. */
export const compare = (a: string, b: string): number => compareAt(a, b, false) || compareAt(a, b, true)

/** Compares at base sensitivity: case is ignored. */
export const fold = (a: string, b: string): number => compareAt(a, b, false)
