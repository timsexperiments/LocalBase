// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The few places where structured output depends on how Go's encoding/json
 * reads and writes JSON, rather than on JSON.parse/JSON.stringify:
 *
 * - Decoding turns lone UTF-16 surrogates into U+FFFD.
 * - `Decoder.Decode` reads only the first value; `Decoder.More` then fails
 *   the answer unless what follows is whitespace, `]` or `}`. Nesting deeper
 *   than 10,000 is an error.
 * - `json.Marshal` sorts object keys by bytes, escapes `<`, `>`, `&`, U+2028
 *   and U+2029, which matters for the 256 KiB schema size limit.
 */

export type JsonObject = { readonly [key: string]: unknown }

export const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v)

/** An own property, never one inherited from Object.prototype. */
export const get = (o: JsonObject | undefined, key: string): unknown =>
  o !== undefined && Object.hasOwn(o, key) ? o[key] : undefined

export const has = (o: JsonObject | undefined, key: string): boolean => o !== undefined && Object.hasOwn(o, key)

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
const LONE_SURROGATES = new RegExp(LONE_SURROGATE.source, "g")

export const wellFormedString = (s: string): string => (LONE_SURROGATE.test(s) ? s.replace(LONE_SURROGATES, "�") : s)

/**
 * The value as Go would have decoded it: strings and keys with lone
 * surrogates replaced by U+FFFD (later duplicate keys win). Returns the same
 * value when nothing changes.
 */
export const wellFormed = (v: unknown): unknown => {
  if (typeof v === "string") return wellFormedString(v)
  if (Array.isArray(v)) {
    let out: Array<unknown> | undefined
    for (let i = 0; i < v.length; i++) {
      const x = wellFormed(v[i])
      if (x !== v[i] && out === undefined) out = v.slice(0, i)
      out?.push(x)
    }
    return out ?? v
  }
  if (isObject(v)) {
    let changed = false
    const entries: Array<readonly [string, unknown]> = []
    for (const [k, x] of Object.entries(v)) {
      const k2 = wellFormedString(k)
      const x2 = wellFormed(x)
      if (k2 !== k || x2 !== x) changed = true
      entries.push([k2, x2])
    }
    if (!changed) return v
    const out: Record<string, unknown> = {}
    for (const [k, x] of entries)
      Object.defineProperty(out, k, { value: x, enumerable: true, writable: true, configurable: true })
    return out
  }
  return v
}

/** Compares strings by their UTF-8 bytes (Go's sort.Strings), which is code point order. */
export const compareBytes = (a: string, b: string): number => {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i)
    const y = b.charCodeAt(i)
    if (x === y) continue
    // A surrogate stands for a code point above U+FFFF, so it sorts after any other unit.
    const sx = x >= 0xd800 && x <= 0xdfff
    const sy = y >= 0xd800 && y <= 0xdfff
    if (sx !== sy) return sx ? 1 : -1
    return x - y
  }
  return a.length - b.length
}

export const sortedKeys = (o: JsonObject): Array<string> => Object.keys(o).sort(compareBytes)

/** A JSON number as Go's `number` helper reads one: finite numbers only (1e400 does not convert). */
export const number = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined)

const MAX_NESTING = 10_000
const isSpace = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d
const SCALAR = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/

/**
 * Decodes the first JSON value in text the way the Go gateway reads a
 * structured answer (`dec.Decode(&v) != nil || dec.More()` means failure).
 * Returns `{ ok: false }` for anything Go would refuse.
 */
export const decodeAnswer = (text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } => {
  const src = wellFormedString(text)
  const n = src.length
  let i = 0
  while (i < n && isSpace(src.charCodeAt(i))) i++
  const start = i
  if (i >= n) return { ok: false }
  const c = src[i]
  if (c === "{" || c === "[") {
    let depth = 0
    for (; i < n; i++) {
      const ch = src[i]
      if (ch === '"') {
        for (i++; i < n && src[i] !== '"'; i++) if (src[i] === "\\") i++
      } else if (ch === "{" || ch === "[") {
        if (++depth > MAX_NESTING) return { ok: false }
      } else if (ch === "}" || ch === "]") {
        if (--depth === 0) break
      }
    }
    if (i >= n) return { ok: false }
    i++
  } else if (c === '"') {
    for (i++; i < n && src[i] !== '"'; i++) if (src[i] === "\\") i++
    if (i >= n) return { ok: false }
    i++
  } else {
    const m = SCALAR.exec(src.slice(i, i + 4096))
    if (m === null) return { ok: false }
    i += m[0].length
  }
  let value: unknown
  try {
    value = JSON.parse(src.slice(start, i))
  } catch {
    return { ok: false }
  }
  let j = i
  while (j < n && isSpace(src.charCodeAt(j))) j++
  if (j < n && src[j] !== "]" && src[j] !== "}") return { ok: false }
  return { ok: true, value: wellFormed(value) }
}

const escapedLength = (s: string): number => {
  let len = 2
  for (const ch of s) {
    const c = ch.codePointAt(0)!
    if (c === 0x22 || c === 0x5c) len += 2
    else if (c < 0x20) len += c === 0x08 || c === 0x0c || c === 0x0a || c === 0x0d || c === 0x09 ? 2 : 6
    else if (c === 0x3c || c === 0x3e || c === 0x26 || c === 0x2028 || c === 0x2029) len += 6
    else if (c < 0x80) len += 1
    else if (c < 0x800) len += 2
    else if (c < 0x10000)
      len += 3 // lone surrogates become U+FFFD: also 3 bytes
    else len += 4
  }
  return len
}

/**
 * The length of `json.Marshal(v)` in bytes, counting until it passes `limit`.
 * Numbers use JavaScript's shortest form, where Go would echo the request's
 * own spelling.
 */
export const marshalledLength = (v: unknown, limit: number): number => {
  let total = 0
  const walk = (x: unknown): void => {
    if (total > limit) return
    if (x === null || x === undefined) total += 4
    else if (typeof x === "boolean") total += x ? 4 : 5
    else if (typeof x === "number") total += Number.isFinite(x) ? JSON.stringify(x).length : 4
    else if (typeof x === "string") total += escapedLength(x)
    else if (Array.isArray(x)) {
      total += 2 + Math.max(0, x.length - 1)
      for (const e of x) walk(e)
    } else if (isObject(x)) {
      const keys = Object.keys(x)
      total += 2 + Math.max(0, keys.length - 1)
      for (const k of keys) {
        total += escapedLength(k) + 1
        walk(x[k])
      }
    }
  }
  walk(v)
  return total
}
