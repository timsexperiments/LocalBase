// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** PUT /_localbase/context-size {"contextSize": tokens or null} (models:manage): for every chat model. */
import { Effect, Result, Schema } from "effect"
import { HttpServerRequest, type HttpServerResponse } from "effect/http"
import { authenticated, can } from "../../../auth/auth.ts"
import { setContextSize } from "../../../library/contextSize.ts"
import { Refused } from "../../../shared/refusal.ts"
import * as ApiError from "../../httpx/errors.ts"
import { utf8Text } from "../../httpx/encode.ts"
import { bodyReader } from "../../httpx/json.ts"
import type { Handler } from "./handler.ts"
import { readUpTo } from "./management.ts"
import { Reply } from "./reply.ts"

const readSize = bodyReader(Schema.Struct({ contextSize: Schema.NullOr(Schema.Int) }), "ignore")

export const contextSizeAPI = (
  h: Handler
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest> =>
  Effect.gen(function* () {
    const r = yield* HttpServerRequest.HttpServerRequest
    const p = yield* h.caller
    const reply = new Reply()
    if (!authenticated(p)) return reply.error(yield* ApiError.unauthorizedHere)
    reply.set("Cache-Control", "no-store")
    // Checked here, not by the route table's gate: the caller is authenticated first, and the 405 carries Cache-Control.
    if (r.method !== "PUT") return reply.error(ApiError.methodNotAllowed("PUT"))
    if (!can(p, "models:manage")) return reply.error(yield* ApiError.forbiddenHere)
    const body = yield* readUpTo(1024)
    const asked = body === undefined || body.length > 1024 ? undefined : readSize(utf8Text(body))
    if (asked === undefined) return reply.error(ApiError.badRequest(`Send {"contextSize": tokens, or null}.`))
    const changed = yield* Effect.result(setContextSize(h.management, asked.contextSize, yield* h.actor))
    if (Result.isSuccess(changed)) {
      const { ctxSize, ctxMode } = h.llm.config()
      return reply.json(200, { contextSize: ctxSize, contextMode: ctxMode })
    }
    const err = changed.failure
    return err instanceof Refused ? reply.refused(err) : reply.error(ApiError.serviceUnavailable(err.service))
  })
