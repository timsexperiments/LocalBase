// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Reading the API's JSON: a value of the wrong type reads as absent. */
import { isObject } from "../shared/guards.ts"

export const parseJSON = (body: Uint8Array | string): unknown => {
  try {
    return JSON.parse(typeof body === "string" ? body : new TextDecoder().decode(body))
  } catch {
    return undefined
  }
}

export const encodeJSON = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value))

export const record = (v: unknown): Record<string, unknown> => (isObject(v) ? v : {})
export const field = (v: unknown, name: string): unknown => record(v)[name]
export const records = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v.filter(isObject) : [])
export const str = (v: unknown): string => (typeof v === "string" ? v : "")
export const optionalString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)
export const strings = (v: unknown): Array<string> =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []
export const num = (v: unknown): number => (typeof v === "number" ? v : 0)
export const optionalNumber = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined)

/** A whole decimal number a double holds exactly. */
export const parseInteger = (s: string): number | undefined => {
  const n = /^[+-]?\d+$/.test(s) ? Number(s) : NaN
  return Number.isSafeInteger(n) ? n : undefined
}
