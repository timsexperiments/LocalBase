// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * json.Unmarshal of a request body into a Go struct: the whole text must be one JSON value, keys
 * match a field exactly or case-insensitively, other keys are ignored, a value of the wrong type
 * fails, and null leaves a field out.
 */
import { DecodeError, decodeFields, type FieldKind } from "../../../auth/decode.ts"
import { validJSON } from "../../httpx/management.ts"
import { isObject } from "../../../shared/guards.ts"

const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n

/** The field a JSON key names: an exact match, else a case-insensitive one (as godecode matches). */
const fieldFor = (names: ReadonlyArray<string>, key: string): string | undefined =>
  names.find((n) => n === key) ?? names.find((n) => n.toLowerCase() === key.toLowerCase())

/**
 * The top-level number fields of kind "int" checked against their literal as Go reads it into an
 * int: only an integer literal (no fraction or exponent, so not 4096.0 or 4.096e3) that fits in an
 * int64. One past what a JS number holds exactly is clamped to the largest safe integer: every
 * caller's range check refuses it just as Go refuses the exact value.
 */
const goInts = (
  root: Record<string, unknown>,
  literals: ReadonlyMap<string, string>,
  fields: Readonly<Record<string, FieldKind>>
): Record<string, unknown> | undefined => {
  const names = Object.keys(fields)
  const out: Record<string, unknown> = { ...root }
  for (const [key, value] of Object.entries(root)) {
    if (typeof value !== "number") continue
    const name = fieldFor(names, key)
    if (name === undefined || fields[name] !== "int") continue
    const literal = literals.get(key)
    if (literal === undefined || !/^-?\d+$/.test(literal)) return undefined
    const n = BigInt(literal)
    if (n < INT64_MIN || n > INT64_MAX) return undefined
    out[key] = Number.isSafeInteger(value) ? value : n < 0n ? Number.MIN_SAFE_INTEGER : Number.MAX_SAFE_INTEGER
  }
  return out
}

/** The decoded fields, or undefined where json.Unmarshal fails. */
export const unmarshalFields = (
  text: string,
  fields: Readonly<Record<string, FieldKind>>
): Record<string, unknown> | undefined => {
  if (!validJSON(text)) return undefined
  // Each object's number literals by key, for the int fields' checks.
  const sources = new WeakMap<object, Map<string, string>>()
  const parsed: unknown = JSON.parse(text, function (this: object, key, value, context?: { source?: string }) {
    if (typeof value === "number" && context?.source !== undefined) {
      const m = sources.get(this) ?? new Map<string, string>()
      m.set(key, context.source)
      sources.set(this, m)
    }
    return value
  })
  const root = isObject(parsed) ? goInts(parsed, sources.get(parsed) ?? new Map(), fields) : parsed
  if (root === undefined) return undefined
  try {
    return decodeFields(root, fields, true)
  } catch (e) {
    if (e instanceof DecodeError) return undefined
    throw e
  }
}
