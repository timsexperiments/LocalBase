// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Bounded request bodies and JSON objects. */
import { Data, Effect, Stream, Result, Schema } from "effect"
import { HttpServerRequest } from "effect/http"
import { isObject, typeName } from "../../shared/guards.ts"
import * as ApiError from "./errors.ts"
import { MAX_NESTING_DEPTH, utf8Text } from "./encode.ts"
import { CurrentRecorder } from "./recorder.ts"
import { parse } from "../../shared/json.ts"
import { jsonReader } from "../../shared/schema.ts"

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

/** The body's JSON value, or undefined when it isn't one or nests too deeply. */
export const decodeBody = (text: string): { readonly value: unknown } | undefined =>
  Result.match(parse(text, MAX_NESTING_DEPTH), { onSuccess: (value) => ({ value }), onFailure: () => undefined })

/**
 * Reads a management body: undefined when it isn't JSON or isn't what the schema says. A field the
 * schema doesn't name is refused unless `unknownKeys` says otherwise.
 */
export const bodyReader = <A, I>(schema: Schema.Codec<A, I>, unknownKeys: "refuse" | "ignore" = "refuse") => {
  const read = jsonReader(schema, { unknownKeys, maxDepth: MAX_NESTING_DEPTH })
  return (text: string): A | undefined => Result.getOrUndefined(read(text))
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
