// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Bounded request bodies and JSON objects (internal/gateway/httpx/json.go, typename.go).
 */
import { Data, Effect, Stream } from "effect"
import { HttpServerRequest } from "effect/http"
import * as ApiError from "./errors.ts"
import { tooDeep, utf8Text } from "./gojson.ts"
import { CurrentRecorder } from "./recorder.ts"

/** The most a request body may hold: 25 MiB. */
export const MAX_REQUEST_BYTES = 25 << 20

/**
 * A body that could not be read: the client went away (aborted: Go's r.Context().Err() != nil), or
 * the read failed otherwise.
 */
export class BodyReadError extends Data.TaggedError("BodyReadError")<{
  readonly aborted: boolean
  readonly cause?: unknown
}> {}

/**
 * Up to max+1 bytes of the request's body: enough to tell that it is longer than max. It is read
 * through the request's body guard when the gateway gave it one, so its deadline holds.
 */
export const readBounded = (
  max: number
): Effect.Effect<Uint8Array, BodyReadError, HttpServerRequest.HttpServerRequest> =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    // The server aborts the request's signal when the client goes away, as Go cancels its context.
    const failed = (cause: unknown) => new BodyReadError({ aborted: clientGone(request), cause })
    const rec = yield* CurrentRecorder
    const guard = rec?.body
    if (guard !== undefined) {
      return yield* Effect.tryPromise({
        try: async () => {
          const chunks: Array<Uint8Array> = []
          let size = 0
          while (size <= max) {
            const chunk = await guard.read()
            if (chunk === undefined) break
            chunks.push(chunk)
            size += chunk.length
          }
          return Buffer.concat(chunks).subarray(0, max + 1)
        },
        catch: failed
      })
    }
    const chunks: Array<Uint8Array> = []
    let size = 0
    yield* request.stream.pipe(
      Stream.takeWhile(() => size <= max),
      Stream.runForEach((chunk) =>
        Effect.sync(() => {
          chunks.push(chunk)
          size += chunk.length
        })
      ),
      Effect.mapError(failed)
    )
    return Buffer.concat(chunks).subarray(0, max + 1)
  })

/** The client went away: the web request's signal (Bun aborts it when the connection closes) has fired. */
const clientGone = (request: HttpServerRequest.HttpServerRequest): boolean =>
  request.source instanceof Request && request.source.signal.aborted

/** TypeName: what a JSON value is, in the request schema's words. */
export const typeName = (v: unknown): string => {
  if (v === null) return "null"
  if (typeof v === "string") return "string"
  if (typeof v === "number") return "number"
  if (typeof v === "boolean") return "boolean"
  if (Array.isArray(v)) return "array"
  if (typeof v === "object") return "object"
  return "unknown"
}

const SPACE = " \t\r\n"
const PRIMITIVE = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/

/** Where the first JSON value in text ends, as Go's decoder would read it; -1 when it is cut short. */
const firstValueEnd = (text: string, start: number): number => {
  const c = text[start]
  if (c === "{" || c === "[" || c === '"') {
    let depth = 0
    let inString = false
    for (let i = start; i < text.length; i++) {
      const ch = text[i]
      if (inString) {
        if (ch === "\\") i++
        else if (ch === '"') {
          inString = false
          if (depth === 0) return i + 1
        }
      } else if (ch === '"') inString = true
      else if (ch === "{" || ch === "[") depth++
      else if (ch === "}" || ch === "]") {
        depth--
        if (depth === 0) return i + 1
      }
    }
    return -1
  }
  const m = PRIMITIVE.exec(text.slice(start))
  return m === null ? text.length : start + m[0].length
}

/**
 * The JSON value of a body, as json.Decoder.Decode then More read it: the first value must be whole,
 * and anything after it (past white space) must start with `]` or `}`, which More does not count as
 * another value. undefined where Go fails.
 */
export const decodeBody = (text: string): { readonly value: unknown } | undefined => {
  let i = 0
  while (i < text.length && SPACE.includes(text[i] ?? "")) i++
  if (i === text.length) return undefined
  const end = firstValueEnd(text, i)
  // Go's scanner refuses a value nested deeper than 10000.
  if (end < 0 || tooDeep(text.slice(i, end))) return undefined
  let value: unknown
  try {
    value = JSON.parse(text.slice(i, end))
  } catch {
    return undefined
  }
  let j = end
  while (j < text.length && SPACE.includes(text[j] ?? "")) j++
  const next = text[j]
  if (next !== undefined && next !== "]" && next !== "}") return undefined
  return { value }
}

/**
 * The request's body as a JSON object (ReadJSON), keeping unknown fields so they pass through to the
 * backend unchanged: 413 past 25 MiB (by Content-Length or by what arrives), 400 for anything but
 * one JSON value, and the request schema's 400 for a value that is not an object. A client that went
 * away is a 499.
 */
export const readJSON: Effect.Effect<
  Record<string, unknown>,
  ApiError.ApiError,
  HttpServerRequest.HttpServerRequest
> = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest
  const declared = Number(request.headers["content-length"] ?? "NaN")
  if (declared > MAX_REQUEST_BYTES) return yield* ApiError.payloadTooLarge()
  const body = yield* readBounded(MAX_REQUEST_BYTES).pipe(
    Effect.mapError((e) => (e.aborted ? ApiError.clientClosed() : ApiError.invalidJson()))
  )
  if (body.length > MAX_REQUEST_BYTES) return yield* ApiError.payloadTooLarge()
  const decoded = decodeBody(utf8Text(body))
  if (decoded === undefined) return yield* ApiError.invalidJson()
  const v = decoded.value
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    // Valid JSON that is not an object fails the request schema, as in TS.
    return yield* ApiError.validationFailed(
      "Validation failed: : Invalid input: expected object, received " + typeName(v)
    )
  }
  return v as Record<string, unknown> // an object, checked above
})
