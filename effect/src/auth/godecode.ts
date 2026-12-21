// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Reading parsed JSON into a record as Go's encoding/json reads it into a struct with
 * DisallowUnknownFields: field names match exactly or else case-insensitively, an unknown one is an
 * error, null leaves a field at its zero value, and a value of the wrong type is an error.
 */

export type FieldKind = "string" | "int" | "bool" | "strings" | "any"

/** Thrown inside {@link decodeFields}; callers turn it into their own error. */
export class DecodeError extends Error {}

const fail = (message: string): never => {
  throw new DecodeError(message)
}

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/** The field a JSON key names: an exact match, else a case-insensitive one. */
const fieldFor = (names: ReadonlyArray<string>, key: string): string | undefined =>
  names.find((n) => n === key) ?? names.find((n) => n.toLowerCase() === key.toLowerCase())

/**
 * The value's fields by name, each decoded by its kind; a field the JSON leaves out or sets to null is
 * absent. unknown: whether keys outside fields are allowed (and ignored), as without
 * DisallowUnknownFields.
 */
export const decodeFields = (
  v: unknown,
  fields: Readonly<Record<string, FieldKind>>,
  unknown = false
): Record<string, unknown> => {
  if (v === null) return {}
  if (!isObject(v)) return fail("not an object")
  const names = Object.keys(fields)
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(v)) {
    const name = fieldFor(names, key)
    if (name === undefined) {
      if (unknown) continue
      fail(`json: unknown field "${key}"`)
      continue
    }
    if (value === null) continue
    const kind = fields[name]
    switch (kind) {
      case "string":
        if (typeof value !== "string") fail(`${name}: not a string`)
        break
      case "int":
        if (typeof value !== "number" || !Number.isSafeInteger(value)) fail(`${name}: not an int`)
        break
      case "bool":
        if (typeof value !== "boolean") fail(`${name}: not a bool`)
        break
      case "strings":
        if (!Array.isArray(value) || !value.every((x) => x === null || typeof x === "string")) {
          fail(`${name}: not a list of strings`)
        }
        out[name] = (value as Array<string | null>).map((x) => x ?? "")
        continue
    }
    out[name] = value
  }
  return out
}

export const str = (fields: Record<string, unknown>, name: string): string => {
  const v = fields[name]
  return typeof v === "string" ? v : ""
}

const PRIMITIVE = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/

/**
 * json.NewDecoder(r).Decode: the first JSON value in text, whatever follows it. JSON.parse refuses
 * trailing bytes; Go's decoder never reads them. Throws a SyntaxError (or DecodeError) where Decode
 * fails: nothing but whitespace, or a value that is malformed or cut short.
 */
export const decodeFirst = (text: string): unknown => {
  let i = 0
  while (i < text.length && " \t\r\n".includes(text[i] ?? "")) i++
  const start = i
  const c = text[i]
  if (c === "{" || c === "[" || c === '"') {
    let depth = 0
    let inString = false
    for (; i < text.length; i++) {
      const ch = text[i]
      if (inString) {
        if (ch === "\\") i++
        else if (ch === '"') {
          inString = false
          if (depth === 0) return JSON.parse(text.slice(start, i + 1))
        }
      } else if (ch === '"') inString = true
      else if (ch === "{" || ch === "[") depth++
      else if (ch === "}" || ch === "]") {
        depth--
        if (depth === 0) return JSON.parse(text.slice(start, i + 1))
      }
    }
    return fail("unexpected EOF")
  }
  const m = PRIMITIVE.exec(text.slice(start))
  // JSON.parse gives the SyntaxError for anything that isn't a value.
  return JSON.parse(m === null ? text.slice(start) : m[0])
}
