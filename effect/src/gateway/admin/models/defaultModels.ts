// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * /_localbase/default-chat-models: the ordered default chat model list. GET needs models:read;
 * POST {"models": [...]} needs models:manage.
 */
import { Effect, Result } from "effect"
import { HttpServerRequest, type HttpServerResponse } from "effect/http"
import { authenticated, can } from "../../../auth/auth.ts"
import { INVALID_DEFAULT_LIST, setDefaultChatModels } from "../../../conf/defaultModels.ts"
import { Refused } from "../../../shared/refusal.ts"
import { defaultLlmList } from "../../../store/config.ts"
import * as ApiError from "../../httpx/errors.ts"
import { utf8Text } from "../../httpx/encode.ts"
import { unmarshalFields } from "./decode.ts"
import type { Handler } from "./handler.ts"
import { Reply } from "./json.ts"
import { readUpTo } from "./management.ts"

export const defaultChatModelsAPI = (
  h: Handler
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest> =>
  Effect.gen(function* () {
    const r = yield* HttpServerRequest.HttpServerRequest
    const p = yield* h.caller
    const reply = new Reply()
    if (!authenticated(p)) return reply.error(yield* ApiError.unauthorizedHere)
    reply.set("Cache-Control", "no-store")
    const answer = Effect.gen(function* () {
      const c = yield* h.llm.defaultModel(false)
      return reply.json(200, {
        effective: { modelId: c.modelId, preferredModelId: c.preferred, reason: c.reason },
        models: defaultLlmList(h.llm.config())
      })
    })
    if (r.method === "GET") {
      if (!can(p, "models:read")) return reply.error(yield* ApiError.forbiddenHere)
      return yield* answer
    }
    if (r.method !== "POST") {
      // Checked here, not by the route table's gate: the caller is authenticated first, and the 405 carries Cache-Control.
      return reply.error(ApiError.methodNotAllowed("GET, POST"))
    }
    if (!can(p, "models:manage")) return reply.error(yield* ApiError.forbiddenHere)
    const body = yield* readUpTo(4096)
    const models = body === undefined || body.length > 4096 ? undefined : modelsOf(utf8Text(body))
    if (models === undefined) return reply.error(ApiError.badRequest(INVALID_DEFAULT_LIST))
    const context = {
      rootDir: h.opts.root.dir,
      sql: h.opts.store.sql,
      catalog: h.opts.catalog,
      publish: h.management.publish,
      changes: h.management.opts.changes
    }
    const changed = yield* Effect.result(setDefaultChatModels(context, models, yield* h.actor))
    if (Result.isSuccess(changed)) return yield* answer
    const err = changed.failure
    return err instanceof Refused ? reply.refused(err) : reply.error(ApiError.serviceUnavailable(err.service))
  })

const modelsOf = (text: string): ReadonlyArray<string> | undefined => {
  const v = unmarshalFields(text, { models: "strings" })
  if (v === undefined) return undefined
  const m = v["models"]
  return Array.isArray(m) ? m.filter((x): x is string => typeof x === "string") : []
}
