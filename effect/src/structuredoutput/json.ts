// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { isObject } from "../shared/guards.ts"

export type JsonObject = { readonly [key: string]: unknown }

/** An own property, never one inherited from Object.prototype. */
export const get = (o: JsonObject | undefined, key: string): unknown =>
  o !== undefined && Object.hasOwn(o, key) ? o[key] : undefined

export const has = (o: JsonObject | undefined, key: string): boolean => o !== undefined && Object.hasOwn(o, key)

/** A finite number: an out-of-range literal such as 1e400 is not one. */
export const number = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined)

const LONE_SURROGATE = /\p{Surrogate}/gu

export const wellFormedString = (s: string): string => s.replace(LONE_SURROGATE, "\ufffd")

/** Replaces lone surrogates in every string and key. */
export const wellFormed = (v: unknown): unknown => {
  if (typeof v === "string") return wellFormedString(v)
  if (Array.isArray(v)) return v.map(wellFormed)
  if (!isObject(v)) return v
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [wellFormedString(k), wellFormed(x)]))
}
