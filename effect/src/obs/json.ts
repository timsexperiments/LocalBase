// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * JSON for log lines and command output: `<`, `>`, `&`, U+2028 and U+2029 escaped, lone surrogates
 * written as U+FFFD, and keys sorted by bytes where asked.
 */
import { wellFormed, wellFormedString } from "../structuredoutput/json.ts"
import { compareBytes } from "../shared/order.ts"

const LS = String.fromCharCode(0x2028)
const PS = String.fromCharCode(0x2029)
const ESCAPES: Record<string, string> = {
  "<": "\\u003c",
  ">": "\\u003e",
  "&": "\\u0026",
  [LS]: "\\u2028",
  [PS]: "\\u2029"
}
const HTML = new RegExp(`[<>&${LS}${PS}]`, "g")

const escapeHtml = (s: string): string => s.replace(HTML, (c) => ESCAPES[c] ?? c)

const replacer = (_key: string, v: unknown): unknown => (typeof v === "bigint" ? Number(v) : v)

/** Keys keep the order they were written in. */
export const marshal = (v: unknown): string => escapeHtml(JSON.stringify(wellFormed(v), replacer) ?? "null")

const sortDeep = (v: unknown): unknown => {
  if (typeof v === "string") return wellFormedString(v)
  if (typeof v === "bigint") return Number(v)
  if (Array.isArray(v)) return v.map(sortDeep)
  if (typeof v === "object" && v !== null && !(v instanceof Date)) {
    const o = v as Record<string, unknown> // a plain record: sorted below
    // A null prototype keeps __proto__ an ordinary data key.
    const out: Record<string, unknown> = Object.create(null)
    for (const k of Object.keys(o).sort(compareBytes)) {
      out[wellFormedString(k)] = sortDeep(o[k])
    }
    return out
  }
  return v
}

/** Every object's keys sorted by bytes. */
export const marshalSorted = (v: unknown): string => escapeHtml(JSON.stringify(sortDeep(v)) ?? "null")

const STRUCT: unique symbol = Symbol.for("localbase/obs/struct")

/**
 * Marks an object so {@link stringifyOrdered} writes its keys in the order they were set. Returns the same
 * object.
 */
export const struct = <T extends object>(fields: T): T => {
  Object.defineProperty(fields, STRUCT, { value: true, enumerable: false })
  return fields
}

const RAW: unique symbol = Symbol.for("localbase/obs/rawJSON")

/** JSON text that {@link stringifyOrdered} writes as it is. It must be valid, compact JSON. */
export interface RawJSON {
  readonly [RAW]: string
}

/** Wraps JSON text so {@link stringifyOrdered} writes it as it is. */
export const rawJSON = (text: string): RawJSON => ({ [RAW]: text })

const isPlainObject = (v: object): boolean => {
  const proto: unknown = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

/** Written by hand so keys keep byte order (even "10" before "9"). */
const encode = (v: unknown): string | undefined => {
  if (typeof v === "object" && v !== null && RAW in v && typeof v[RAW] === "string") return v[RAW]
  if (typeof v === "object" && v !== null && "toJSON" in v && typeof v.toJSON === "function") {
    const j: unknown = v.toJSON()
    if (j !== v) return encode(j)
  }
  if (typeof v === "string") return JSON.stringify(wellFormedString(v))
  if (typeof v === "bigint") return JSON.stringify(Number(v))
  if (typeof v !== "object" || v === null) return JSON.stringify(v) // undefined for undefined, functions, symbols
  if (Array.isArray(v)) return "[" + v.map((x) => encode(x) ?? "null").join(",") + "]"
  const o = v as Record<string, unknown> // its own enumerable fields, as JSON.stringify reads them
  const keys = Object.keys(o)
  if (isPlainObject(v) && !Object.hasOwn(v, STRUCT)) keys.sort(compareBytes)
  const fields: Array<string> = []
  for (const k of keys) {
    const x = encode(o[k])
    if (x !== undefined) fields.push(JSON.stringify(wellFormedString(k)) + ":" + x)
  }
  return "{" + fields.join(",") + "}"
}

/**
 * For command output: a plain object's keys are sorted by bytes; an object marked with
 * {@link struct}, or a class instance, keeps the order they were set.
 */
export const stringifyOrdered = (v: unknown): string => escapeHtml(encode(v) ?? "null")

// A parsed event often arrives with its keys already in wire order. Avoid
// copying and sorting it again. Only JSON data (no bigint or toJSON) qualifies.
const inWireOrder = (v: unknown): boolean => {
  if (typeof v === "string") return wellFormedString(v) === v
  if (v === null || typeof v !== "object") return true
  if (Array.isArray(v)) return v.every(inWireOrder)
  let previous = ""
  for (const key of Object.keys(v)) {
    if (
      compareBytes(previous, key) > 0 ||
      wellFormedString(key) !== key ||
      !inWireOrder((v as Record<string, unknown>)[key])
    )
      return false
    previous = key
  }
  return true
}

export const marshalParsed = (event: Record<string, unknown>): string =>
  inWireOrder(event) ? escapeHtml(JSON.stringify(event)) : marshalSorted(event)
