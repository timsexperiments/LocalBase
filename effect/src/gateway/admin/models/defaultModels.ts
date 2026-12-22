// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * /_localbase/default-chat-models (default_models.go, Go only, DESIGN §18): the ordered default chat
 * model list. GET needs models:read; POST {"models": [...]} needs models:manage. One id makes it the
 * active LLM alone; a list holds selected chat models.
 */
import { Effect, Result } from "effect"
import { HttpServerRequest, type HttpServerResponse } from "effect/http"
import { authenticated, can } from "../../../auth/auth.ts"
import { isDecision, isEmbedding } from "../../../catalog/spec.ts"
import { defaultLlmList } from "../../../store/config.ts"
import * as ApiError from "../../httpx/errors.ts"
import { utf8Text } from "../../httpx/encode.ts"
import { unmarshalFields } from "./decode.ts"
import { MgmtError } from "./files.ts"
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
    if (models === undefined || models.length === 0 || models.length > 8) {
      return reply.error(
        ApiError.badRequest('Send {"models": [...]} with one to eight chat model IDs, first choice first.')
      )
    }
    const updated = yield* Effect.result(
      h.updateConfig((c) => {
        const seen = new Set<string>()
        for (const id of models) {
          const spec = h.opts.catalog.byId(id)
          if (!(c.selected["llm"] ?? []).includes(id)) {
            return Result.fail(
              new MgmtError({ code: "invalid_request", message: `${id} is not an enabled chat model.` })
            )
          }
          if (spec !== undefined && (isDecision(spec) || isEmbedding(spec))) {
            return Result.fail(new MgmtError({ code: "invalid_request", message: `${id} is not a chat model.` }))
          }
          if (seen.has(id)) {
            return Result.fail(new MgmtError({ code: "invalid_request", message: "Each model can appear once." }))
          }
          seen.add(id)
        }
        // One model is the active LLM itself. A list leaves activeLlmModel alone: TS launches it at
        // start after a rollback, without the fit fallback.
        c.defaultLlms = undefined
        if (models.length === 1) c.active["llm"] = models[0]!
        else c.defaultLlms = [...models]
        return Result.succeed(undefined)
      })
    )
    if (Result.isFailure(updated)) {
      const e = updated.failure
      if (e instanceof MgmtError) return reply.fail(400, "invalid_request_error", e.code, e.message)
      yield* Effect.logError("Default chat models update failed.").pipe(
        Effect.annotateLogs({ event: "models.default-update-failed", error: e.message })
      )
      return reply.error(ApiError.serviceUnavailable("Model management"))
    }
    yield* Effect.logInfo("Default chat models changed.").pipe(
      Effect.annotateLogs({ event: "models.defaults-changed", models })
    )
    return yield* answer
  })

/** json.Unmarshal into struct { Models []string }: undefined where it fails. */
const modelsOf = (text: string): ReadonlyArray<string> | undefined => {
  const v = unmarshalFields(text, { models: "strings" })
  if (v === undefined) return undefined
  const m = v["models"]
  return Array.isArray(m) ? m.filter((x): x is string => typeof x === "string") : []
}
