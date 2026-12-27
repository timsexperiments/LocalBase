// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later

/** A non-null, non-array object. */
export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/** Nothing worth writing: undefined, "", 0, false, or a list or object with nothing in it. */
export const isEmpty = (v: unknown): boolean => {
  if (Array.isArray(v)) return v.length === 0
  return isObject(v) ? Object.keys(v).length === 0 : v === undefined || v === "" || v === 0 || v === false
}

/** What a JSON value is, as validation messages name it. */
export const typeName = (v: unknown): string => {
  if (v === null) return "null"
  if (typeof v === "string") return "string"
  if (typeof v === "number") return "number"
  if (typeof v === "boolean") return "boolean"
  if (Array.isArray(v)) return "array"
  if (typeof v === "object") return "object"
  return "unknown"
}
