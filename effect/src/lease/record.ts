// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The small JSON records the lease and the root keep on disk (owner records, the root marker),
 * written and read as Go's encoding/json writes and reads a struct.
 */

/** json.Marshal's text: JSON.stringify with Go's HTML-safe escapes. */
export const marshal = (v: unknown): string =>
  (JSON.stringify(v) ?? "null").replace(
    /[<>&\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`
  )

export type FieldKind = "string" | "int"

export type Decoded<F extends Record<string, FieldKind>> = {
  -readonly [K in keyof F]: F[K] extends "int" ? number : string
}

/** A decoded record, or why {@link decode} refused it (worded as Go's decoder words it where that is simple). */
export type DecodeResult<A> =
  { readonly ok: true; readonly value: A } | { readonly ok: false; readonly problem: string }

/**
 * json.Unmarshal into a struct of strings and ints: a missing field or a null is the zero value, a
 * field of the wrong type fails, and other fields are ignored unless `strict` (Go's
 * DisallowUnknownFields). `goType` is the struct's Go type (`root.marker`), named in type errors as
 * encoding/json names it.
 */
export const decode = <F extends Record<string, FieldKind>>(
  raw: string,
  fields: F,
  goType: string,
  strict = false
): DecodeResult<Decoded<F>> => {
  // The source text of each number, by the object holding it: Go names a number by its text.
  const sources = new WeakMap<object, Map<string, string>>()
  let value: unknown
  try {
    value = JSON.parse(raw, function (this: object, key: string, v: unknown, context?: { source?: string }) {
      if (typeof v === "number" && context?.source !== undefined) {
        const held = sources.get(this) ?? new Map<string, string>()
        held.set(key, context.source)
        sources.set(this, held)
      }
      return v
    })
  } catch (e) {
    return { ok: false, problem: e instanceof Error ? e.message : String(e) }
  }
  const out: Record<string, string | number> = {}
  for (const [name, kind] of Object.entries(fields)) out[name] = kind === "int" ? 0 : ""
  // A narrow cast: every field of F is set here with the type its kind names.
  const result = { ok: true, value: out as Decoded<F> } as const
  if (value === null) return result // Go: null leaves a struct as it is
  if (typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, problem: `json: cannot unmarshal ${goKind(value)} into Go value of type ${goType}` }
  }
  const struct = goType.slice(goType.lastIndexOf(".") + 1)
  const numbers = sources.get(value)
  for (const [name, v] of Object.entries(value)) {
    const kind = fields[name]
    if (kind === undefined) {
      if (strict) return { ok: false, problem: `json: unknown field "${name}"` }
      continue
    }
    if (v === null) continue
    if (kind === "string" && typeof v === "string") {
      out[name] = v
      continue
    }
    let found = goKind(v)
    if (kind === "int" && typeof v === "number") {
      const text = numbers?.get(name) ?? String(v)
      if (fitsInt64(text)) {
        // Above 2^53 the value loses precision, as any JavaScript number does.
        out[name] = Number(text)
        continue
      }
      found = `number ${text}` // Go's strconv.ParseInt refused it: 1.5, 1.0, 1e2, 2^63
    }
    return {
      ok: false,
      problem: `json: cannot unmarshal ${found} into Go struct field ${struct}.${name} of type ${kind}`
    }
  }
  return result
}

/** The kind encoding/json names a JSON value by in an UnmarshalTypeError. */
const goKind = (v: unknown): string =>
  Array.isArray(v) ? "array" : typeof v === "boolean" ? "bool" : typeof v === "number" ? "number" : typeof v

const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n

/** strconv.ParseInt(text, 10, 64) succeeds. */
const fitsInt64 = (text: string): boolean => {
  if (!/^-?\d+$/.test(text)) return false
  const n = BigInt(text)
  return n >= INT64_MIN && n <= INT64_MAX
}

/** time.Time.UTC().Format("2006-01-02T15:04:05.000Z"). */
export const isoMillis = (ms: number): string => new Date(ms).toISOString()

const RFC3339 = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/

/** time.Parse(time.RFC3339Nano, s) as milliseconds, or undefined when it doesn't parse. */
export const parseRFC3339 = (s: string): number | undefined => {
  const m = RFC3339.exec(s)
  if (m === null) return undefined
  const fraction = m[2] === undefined ? "" : m[2].slice(0, 4)
  const t = Date.parse(`${m[1]}${fraction}${m[3]}`)
  return Number.isNaN(t) ? undefined : t
}
