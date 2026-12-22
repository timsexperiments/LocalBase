// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * JSON where `JSON.stringify` and `JSON.parse` are not enough. The writers escape `<`, `>`, `&`, U+2028
 * and U+2029, so the text is safe inside HTML, and write lone surrogates as U+FFFD.
 */
import { Data, Result } from "effect"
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

export const MAX_PARSE_DEPTH = 1000

export class JsonParseError extends Data.TaggedError("JsonParseError")<{ readonly message: string }> {}

/** Whether JSON text nests arrays and objects deeper than `max`; brackets inside strings don't count. */
export const nestsDeeperThan = (text: string, max: number): boolean => {
  let depth = 0
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      if (c === "\\") i++
      else if (c === '"') inString = false
    } else if (c === '"') inString = true
    else if (c === "[" || c === "{") {
      if (++depth > max) return true
    } else if (c === "]" || c === "}") depth--
  }
  return false
}

/** `JSON.parse` with a nesting limit, its failures in the result. */
export const parse = (input: string | Uint8Array): Result.Result<unknown, JsonParseError> => {
  const text = typeof input === "string" ? input : new TextDecoder().decode(input)
  if (nestsDeeperThan(text, MAX_PARSE_DEPTH)) return Result.fail(new JsonParseError({ message: "nested too deeply" }))
  return Result.try({
    try: () => JSON.parse(text) as unknown,
    catch: (e) => new JsonParseError({ message: e instanceof Error ? e.message : String(e) })
  })
}
