// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Where Go's encoding/json and JSON.parse part ways on a request body: the byte order mark, which
 * TextDecoder drops by default and Go refuses, and Go's nesting limit, which JSON.parse lacks.
 */

const decoder = new TextDecoder("utf-8", { ignoreBOM: true })

/** The bytes as text, as Go's string(b) reads them: a leading byte order mark is kept, not dropped. */
export const utf8Text = (b: Uint8Array): string => decoder.decode(b)

/** encoding/json's scanner refuses a value nested deeper than this ("exceeded max depth"). */
export const MAX_NESTING_DEPTH = 10000

/**
 * Whether the first JSON value in text nests deeper than Go's scanner allows. Only the first value is
 * looked at: Go's decoder reads no further, and anything after it fails json.Valid and Unmarshal anyway.
 */
export const tooDeep = (text: string): boolean => {
  let depth = 0
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (inString) {
      if (c === 0x5c) i++
      else if (c === 0x22) inString = false
      continue
    }
    if (c === 0x22) inString = true
    else if (c === 0x7b || c === 0x5b) {
      if (++depth > MAX_NESTING_DEPTH) return true
    } else if (c === 0x7d || c === 0x5d) {
      if (--depth <= 0) return false
    } else if (depth === 0 && c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) {
      // The first value is a string or a primitive: no nesting.
      return false
    }
  }
  return false
}
