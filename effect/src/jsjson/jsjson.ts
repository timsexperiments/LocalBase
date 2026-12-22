// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Data, Result } from "effect"

export const MAX_PARSE_DEPTH = 1000

export class JsonParseError extends Data.TaggedError("JsonParseError")<{ readonly message: string }> {}

/** A string (skipped, so its brackets don't count) or one bracket. */
const STRING_OR_BRACKET = /"(?:[^"\\]|\\[\s\S])*"?|[[\]{}]/g

const nestsTooDeeply = (text: string): boolean => {
  let depth = 0
  for (const [token] of text.matchAll(STRING_OR_BRACKET)) {
    if (token === "[" || token === "{") {
      if (++depth > MAX_PARSE_DEPTH) return true
    } else if (token === "]" || token === "}") depth--
  }
  return false
}

/** JSON.parse with a nesting limit, its failures in the result. */
export const parse = (input: string | Uint8Array): Result.Result<unknown, JsonParseError> => {
  const text = typeof input === "string" ? input : new TextDecoder().decode(input)
  if (nestsTooDeeply(text)) return Result.fail(new JsonParseError({ message: "nested too deeply" }))
  return Result.try({
    try: () => JSON.parse(text) as unknown,
    catch: (e) => new JsonParseError({ message: e instanceof Error ? e.message : String(e) })
  })
}

export const stringify = (v: unknown): string => JSON.stringify(v) ?? "null"

export const indent = (v: unknown): string => JSON.stringify(v, null, 2) ?? "null"

/** A double as JSON.stringify writes it. */
export const number = (f: number): string => (Number.isFinite(f) ? String(f) : "null")

export const toFixed1 = (x: number): string => x.toFixed(1)
