// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Bounded request bodies and JSON objects. */
import { Data, Effect, Stream } from "effect"
import { HttpServerRequest } from "effect/http"
import { isObject } from "../../shared/guards.ts"
import * as ApiError from "./errors.ts"
import { tooDeep, utf8Text } from "./encode.ts"
import { CurrentRecorder } from "./recorder.ts"

/** The most a request body may hold: 25 MiB. */
export const MAX_REQUEST_BYTES = 25 << 20

/** A body that could not be read; aborted when the client went away. */
export class BodyReadError extends Data.TaggedError("BodyReadError")<{
  readonly aborted: boolean
  readonly cause?: unknown
}> {}

/** Up to max+1 bytes of the body, enough to tell that it is longer than max. */
export const readBounded = (
  max: number
): Effect.Effect<Uint8Array, BodyReadError, HttpServerRequest.HttpServerRequest> =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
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

// Bun aborts the web request's signal when the connection closes.
const clientGone = (request: HttpServerRequest.HttpServerRequest): boolean =>
  request.source instanceof Request && request.source.signal.aborted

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

/** The body's JSON value, or undefined when it isn't one or nests too deeply. */
export const decodeBody = (text: string): { readonly value: unknown } | undefined => {
  if (tooDeep(text)) return undefined
  try {
    return { value: JSON.parse(text) }
  } catch {
    return undefined
  }
}

/**
 * The request's body as a JSON object, unknown fields kept so they reach the backend: 413 past the
 * limit, 400 for anything but a JSON object, 499 when the client went away.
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
  if (!isObject(v)) {
    return yield* ApiError.validationFailed(
      "Validation failed: : Invalid input: expected object, received " + typeName(v)
    )
  }
  return v
})
