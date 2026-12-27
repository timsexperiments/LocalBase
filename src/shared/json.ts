// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * JSON where `JSON.stringify` and `JSON.parse` are not enough. The writers escape `<`, `>`, `&`, U+2028
 * and U+2029, so the text is safe inside HTML, and write lone surrogates as U+FFFD.
 */
import { Data, Result } from "effect"
import { errorText } from "./errors.ts"
import { isEmpty } from "./guards.ts"
import { compareBytes } from "./order.ts"

const LONE_SURROGATE = /\p{Surrogate}/gu

export const wellFormedString = (s: string): string => s.replace(LONE_SURROGATE, "\ufffd")

const HTML_UNSAFE = /[<>&\u2028\u2029]/g

const escapeHtml = (s: string): string =>
  s.replace(HTML_UNSAFE, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))

const STRUCT: unique symbol = Symbol.for("localbase/json/struct")

/** Marks an object so {@link stringifyOrdered} keeps its keys in the order they were set. */
export const struct = <T extends object>(fields: T): T => {
  Object.defineProperty(fields, STRUCT, { value: true, enumerable: false })
  return fields
}

const RAW: unique symbol = Symbol.for("localbase/json/raw")

export interface RawJSON {
  readonly [RAW]: string
}

/** JSON text, valid and compact, that {@link stringifyOrdered} writes as it is. */
export const rawJSON = (text: string): RawJSON => ({ [RAW]: text })

const isPlainObject = (v: object): boolean => {
  const proto: unknown = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

// Written by hand because JSON.stringify moves integer-like keys ahead of the rest.
const encode = (v: unknown, sorted: (o: object) => boolean): string | undefined => {
  if (typeof v === "object" && v !== null && RAW in v && typeof v[RAW] === "string") return v[RAW]
  if (typeof v === "object" && v !== null && "toJSON" in v && typeof v.toJSON === "function") {
    const json: unknown = v.toJSON()
    if (json !== v) return encode(json, sorted)
  }
  if (typeof v === "string") return JSON.stringify(wellFormedString(v))
  if (typeof v === "bigint") return JSON.stringify(Number(v))
  if (typeof v !== "object" || v === null) return JSON.stringify(v)
  if (Array.isArray(v)) return "[" + v.map((x) => encode(x, sorted) ?? "null").join(",") + "]"
  const o = v as Record<string, unknown> // its own enumerable fields, as JSON.stringify reads them
  const keys = Object.keys(o)
  if (sorted(v)) keys.sort(compareBytes)
  const fields: Array<string> = []
  for (const k of keys) {
    const x = encode(o[k], sorted)
    if (x !== undefined) fields.push(JSON.stringify(wellFormedString(k)) + ":" + x)
  }
  return "{" + fields.join(",") + "}"
}

const write = (v: unknown, sorted: (o: object) => boolean): string => escapeHtml(encode(v, sorted) ?? "null")

/** Keys keep the order they were set. */
export const marshal = (v: unknown): string => write(v, () => false)

/** Every object's keys sorted by bytes. */
export const marshalSorted = (v: unknown): string => write(v, () => true)

/** For command output: plain objects sorted, {@link struct}s and class instances in the order set. */
export const stringifyOrdered = (v: unknown): string => write(v, (o) => isPlainObject(o) && !Object.hasOwn(o, STRUCT))

/** For files people read: indented, keys in the order set. */
export const marshalIndent = (v: unknown): string =>
  escapeHtml(JSON.stringify(v, (_, x: unknown) => (typeof x === "string" ? wellFormedString(x) : x), 2))

/** The object without those of the named fields that are empty. */
export const omitEmpty = (fields: object, ...names: ReadonlyArray<string>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(fields).filter(([name, v]) => !(names.includes(name) && isEmpty(v))))

export const MAX_PARSE_DEPTH = 1000

export class JsonParseError extends Data.TaggedError("JsonParseError")<{ readonly message: string }> {}

/** The index of the quote that closes a string, given its opening quote; -1 when nothing does. */
const closingQuote = (text: string, opening: number): number => {
  for (let end = text.indexOf('"', opening + 1); end >= 0; end = text.indexOf('"', end + 1)) {
    let backslashes = 0
    while (text.charCodeAt(end - 1 - backslashes) === 0x5c) backslashes++
    if (backslashes % 2 === 0) return end
  }
  return -1
}

/** Whether JSON text nests arrays and objects deeper than `max`; brackets inside strings don't count. */
export const nestsDeeperThan = (text: string, max: number): boolean => {
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 0x22) {
      i = closingQuote(text, i)
      if (i < 0) return false
    } else if (c === 0x5b || c === 0x7b) {
      if (++depth > max) return true
    } else if (c === 0x5d || c === 0x7d) depth--
  }
  return false
}

/**
 * `JSON.parse` with a nesting limit, so that walking the value can't overflow the stack, and its failures
 * in the result. The last of a repeated key wins, and `__proto__` is a key like any other.
 */
export const parse = (
  input: string | Uint8Array,
  maxDepth = MAX_PARSE_DEPTH
): Result.Result<unknown, JsonParseError> => {
  const text = typeof input === "string" ? input : new TextDecoder().decode(input)
  if (nestsDeeperThan(text, maxDepth)) return Result.fail(new JsonParseError({ message: "nested too deeply" }))
  return Result.try({
    try: () => JSON.parse(text) as unknown,
    catch: (e) => new JsonParseError({ message: errorText(e) })
  })
}
