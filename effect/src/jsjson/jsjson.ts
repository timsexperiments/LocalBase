// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * JavaScript's JSON round trip (internal/jsjson).
 *
 * The Go package reproduces what JSON.parse and JSON.stringify do (property order, number and
 * string formatting) so that checksums over JSON.stringify output match. Here those are the
 * built-ins. What is left is what the Go parser adds on top: a document may nest at most
 * {@link MAX_PARSE_DEPTH} deep, and anything but whitespace after it is "trailing data".
 */
import { Data, Result } from "effect"

/** How deeply a document may nest, as the Go parser allows. */
export const MAX_PARSE_DEPTH = 1000

export class JsonParseError extends Data.TaggedError("JsonParseError")<{ readonly message: string }> {}

const tooDeep = () => new JsonParseError({ message: "nested too deeply" })

const isSpace = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d

/**
 * Where the first value of text ends, or an error if it nests too deeply. Only brackets and string
 * bounds are tracked; JSON.parse judges everything else.
 */
const firstValueEnd = (text: string): Result.Result<number, JsonParseError> => {
  let i = 0
  while (i < text.length && isSpace(text.charCodeAt(i))) i++
  let depth = 0
  for (; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 0x22) {
      // a string: skip to its closing quote
      for (i++; i < text.length; i++) {
        const s = text.charCodeAt(i)
        if (s === 0x5c) i++
        else if (s === 0x22) break
      }
      if (depth === 0) return Result.succeed(i + 1)
    } else if (c === 0x5b || c === 0x7b) {
      if (depth >= MAX_PARSE_DEPTH) return Result.fail(tooDeep())
      depth++
    } else if (c === 0x5d || c === 0x7d) {
      depth--
      if (depth <= 0) return Result.succeed(i + 1)
    } else if (depth === 0) {
      // a scalar: it ends where a structural character or whitespace starts
      while (i < text.length && !isSpace(text.charCodeAt(i)) && !',[]{}":'.includes(text.charAt(i))) i++
      return Result.succeed(i)
    }
  }
  return Result.succeed(text.length)
}

/**
 * JSON.parse, refusing a document that nests more than {@link MAX_PARSE_DEPTH} deep or has anything
 * but whitespace after it.
 */
export const parse = (input: string | Uint8Array): Result.Result<unknown, JsonParseError> => {
  // ignoreBOM keeps a leading byte-order mark in the text, so it is refused as Go refuses it
  const text = typeof input === "string" ? input : new TextDecoder("utf-8", { ignoreBOM: true }).decode(input)
  const end = firstValueEnd(text)
  if (Result.isFailure(end)) return end
  let value: unknown
  try {
    value = JSON.parse(text.slice(0, end.success))
  } catch (e) {
    return Result.fail(new JsonParseError({ message: e instanceof Error ? e.message : String(e) }))
  }
  for (let i = end.success; i < text.length; i++) {
    if (!isSpace(text.charCodeAt(i))) return Result.fail(new JsonParseError({ message: "trailing data" }))
  }
  return Result.succeed(value)
}

/** JSON.stringify(v) without indentation. */
export const stringify = (v: unknown): string => JSON.stringify(v) ?? "null"

/** JSON.stringify(v, null, 2). */
export const indent = (v: unknown): string => JSON.stringify(v, null, 2) ?? "null"

/** A double as JSON.stringify writes it: Number.prototype.toString, and null when not finite. */
export const number = (f: number): string => (Number.isFinite(f) ? String(f) : "null")

/** Number.prototype.toFixed(1). */
export const toFixed1 = (x: number): string => x.toFixed(1)
