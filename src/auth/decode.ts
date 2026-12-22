// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { isObject } from "../shared/guards.ts"

export type FieldKind = "string" | "int" | "bool" | "strings" | "any"

/** Thrown by {@link decodeFields}; callers turn it into their own error. */
export class DecodeError extends Error {}

const fail = (message: string): never => {
  throw new DecodeError(message)
}

const matches = (kind: FieldKind, value: unknown): boolean => {
  switch (kind) {
    case "string":
      return typeof value === "string"
    case "int":
      return Number.isSafeInteger(value)
    case "bool":
      return typeof value === "boolean"
    case "strings":
      return Array.isArray(value) && value.every((x) => typeof x === "string")
    case "any":
      return true
  }
}

/**
 * The value's fields by name, each checked against its kind; a field left out or set to null is
 * absent. An unknown key is an error unless `unknown` allows it, in which case it is dropped.
 */
export const decodeFields = (
  v: unknown,
  fields: Readonly<Record<string, FieldKind>>,
  unknown = false
): Record<string, unknown> => {
  if (v === null) return {}
  if (!isObject(v)) return fail("not an object")
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(v)) {
    const kind = Object.hasOwn(fields, key) ? fields[key] : undefined
    if (kind === undefined) {
      if (!unknown) fail(`json: unknown field "${key}"`)
      continue
    }
    if (value === null) continue
    if (!matches(kind, value)) fail(`${key}: not of type ${kind}`)
    out[key] = value
  }
  return out
}

export const str = (fields: Record<string, unknown>, name: string): string => {
  const v = fields[name]
  return typeof v === "string" ? v : ""
}

/** A list, empty when the field was absent. */
export const decodeList = (v: unknown, name: string): Array<unknown> => {
  if (v === undefined) return []
  if (!Array.isArray(v)) return fail(`${name}: not a list`)
  return v
}

/** The strings of a field decodeFields read as "strings". */
export const strings = (v: unknown): Array<string> =>
  Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : "")) : []

/** The JSON value in text. Throws a SyntaxError for anything else. */
export const decodeFirst = (text: string): unknown => JSON.parse(text)
