// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Reads the body a run is created with. */
import { Effect } from "effect"
import { HttpServerRequest } from "effect/http"
import { utf8Text } from "../httpx/encode.ts"
import * as ApiError from "../httpx/errors.ts"
import { MAX_REQUEST_BYTES, readBounded } from "../httpx/json.ts"
import { streamingChatBody } from "./chatbody.ts"
import { CHAT_TARGET, MAX_BODY } from "./runs.ts"

const encoder = new TextEncoder()

/**
 * The /v1 body. Chat runs always stream upstream so that partial output exists at every moment;
 * media bodies pass through as they are, for the /v1 route to check.
 */
export const readRunBody = (
  target: string
): Effect.Effect<Uint8Array | ApiError.ApiError, never, HttpServerRequest.HttpServerRequest> =>
  Effect.gen(function* () {
    if (target !== CHAT_TARGET) {
      const req = yield* HttpServerRequest.HttpServerRequest
      if (Number(req.headers["content-length"] ?? "NaN") > MAX_BODY) return ApiError.payloadTooLarge()
      const b = yield* readBounded(MAX_BODY).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (b === undefined) return ApiError.badRequest("The request body could not be read.")
      if (b.length > MAX_BODY) return ApiError.payloadTooLarge()
      return b
    }
    const req = yield* HttpServerRequest.HttpServerRequest
    if (Number(req.headers["content-length"] ?? "NaN") > MAX_REQUEST_BYTES) return ApiError.payloadTooLarge()
    const b = yield* readBounded(MAX_REQUEST_BYTES).pipe(
      Effect.catch((e) => Effect.succeed(e.aborted ? ApiError.clientClosed() : ApiError.invalidJson()))
    )
    if (b instanceof ApiError.ApiError) return b
    if (b.length > MAX_REQUEST_BYTES) return ApiError.payloadTooLarge()
    const text = streamingChatBody(utf8Text(b))
    return typeof text === "string" ? encoder.encode(text) : text
  })
