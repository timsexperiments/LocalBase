// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * POST /_localbase/model-discovery (models:manage): Hugging Face search, repository preview, add, and
 * install of a published recipe. Hub failures are 502s, bad input 400s; the token never appears in a response.
 */
import { Effect, Result, Schema } from "effect"
import { HttpServerRequest, type HttpServerResponse } from "effect/http"
import { authenticated, can } from "../../../auth/auth.ts"
import { name as specName } from "../../../catalog/spec.ts"
import { ADDABLE_KINDS } from "../../../hub/classify.ts"
import { Client, repoUrl, SEARCH_SORTS } from "../../../hub/client.ts"
import { ConflictError, discover, previewRepository } from "../../../hub/discovery.ts"
import { HubError, InvalidRepoError } from "../../../hub/reference.ts"
import { hfToken } from "../../../hub/settings.ts"
import { addModel, installRecipe } from "../../../library/hubModels.ts"
import { Refused } from "../../../shared/refusal.ts"
import * as ApiError from "../../httpx/errors.ts"
import { utf8Text } from "../../httpx/encode.ts"
import { bodyReader } from "../../httpx/json.ts"
import type { Handler } from "./handler.ts"
import { Reply } from "./reply.ts"
import { contentLength, readUpTo } from "./management.ts"

const between = (min: number, max: number) => Schema.String.check(Schema.isMinLength(min), Schema.isMaxLength(max))
const repo = between(3, 200)

/** The request a discovery body asks for, or undefined when it is not one. */
export const parseDiscovery = bodyReader(
  Schema.Union([
    Schema.Struct({
      action: Schema.Literal("search"),
      query: between(0, 200).pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
      kind: Schema.Literals(ADDABLE_KINDS).pipe(Schema.withDecodingDefaultKey(Effect.succeed("llm" as const))),
      sort: Schema.Literals(SEARCH_SORTS).pipe(Schema.withDecodingDefaultKey(Effect.succeed("downloads" as const)))
    }),
    Schema.Struct({ action: Schema.Literal("preview"), repo }),
    Schema.Struct({
      action: Schema.Literal("add"),
      repo,
      selector: Schema.optionalKey(between(1, 300)),
      modelId: Schema.optionalKey(between(1, 200)),
      install: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false)))
    }),
    Schema.Struct({ action: Schema.Literal("install-recipe"), modelId: between(1, 200) })
  ])
)

const UPSTREAM_HUB_RE = /Could not reach|answered \d|not JSON|does not understand/

export const modelDiscoveryAPI = (
  h: Handler
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest> =>
  Effect.gen(function* () {
    const r = yield* HttpServerRequest.HttpServerRequest
    const p = yield* h.caller
    const reply = new Reply()
    if (!authenticated(p)) return reply.error(yield* ApiError.unauthorizedHere)
    if (r.method !== "POST") {
      // Checked here, not by the route table's gate: this handler authenticates the caller first, and 401 comes before 405.
      return reply.error(ApiError.methodNotAllowed("POST"))
    }
    if (!can(p, "models:manage")) return reply.error(yield* ApiError.forbiddenHere)
    reply.set("Cache-Control", "no-store")
    const body = yield* readUpTo(2048)
    if (contentLength(r) > 2048 || (body !== undefined && body.length > 2048)) {
      reply.set("Connection", "close")
      return reply.fail(
        413,
        "invalid_request_error",
        "validation_failed",
        "Model discovery body exceeds the 2048 byte limit."
      )
    }
    const req = body === undefined ? undefined : parseDiscovery(utf8Text(body))
    if (req === undefined) return reply.error(ApiError.badRequest("Invalid model discovery payload."))
    const token = yield* hfToken(h.llm.config().hfToken)
    const client = new Client({ root: h.opts.root.dir, token })
    const failure = (status: number, code: string, message: string) =>
      reply.fail(status, "invalid_request_error", code, message)
    const fail = (err: unknown) =>
      Effect.gen(function* () {
        if (err instanceof InvalidRepoError) {
          return failure(400, "validation_failed", "Expected a Hugging Face repository as <org>/<repo>.")
        }
        if (err instanceof Refused) return reply.refused(err)
        if (err instanceof ConflictError) return failure(409, "catalog_conflict", err.message)
        if (err instanceof HubError) {
          const upstream = UPSTREAM_HUB_RE.test(err.message)
          let status = 400
          let code = "hub_rejected"
          if (upstream) {
            status = 502
            code = "hub_unavailable"
          }
          if (err.code !== "") code = err.code
          return failure(status, code, err.message)
        }
        yield* Effect.logError("Model discovery failed.").pipe(
          Effect.annotateLogs({
            event: "models.discovery-failed",
            error: err instanceof Error ? err.message : String(err)
          })
        )
        return reply.error(ApiError.serviceUnavailable("Model discovery"))
      })
    const cat = h.opts.catalog
    const { library } = h.opts
    const device = library === undefined ? undefined : { host: library.host(), registry: library.registry }
    switch (req.action) {
      case "search": {
        const found = yield* Effect.result(
          discover(client, cat, req.kind, req.query, yield* h.opts.machine, 20, 12, device, req.sort)
        )
        if (Result.isFailure(found)) return yield* fail(found.failure)
        return reply.json(200, {
          cached: found.success.cached,
          hits: found.success.hits,
          kind: req.kind,
          query: req.query
        })
      }
      case "preview": {
        const preview = yield* Effect.result(previewRepository(client, cat, req.repo, yield* h.opts.machine, device))
        if (Result.isFailure(preview)) return yield* fail(preview.failure)
        return reply.json(200, { preview: preview.success, repo: req.repo, url: repoUrl(req.repo) })
      }
      case "install-recipe": {
        const done = yield* Effect.result(installRecipe(h.management, req.modelId, yield* h.actor))
        if (Result.isFailure(done)) return yield* fail(done.failure)
        const { model, operation } = done.success
        return reply.json(200, {
          displayName: specName(model),
          kind: model.kind,
          modelId: model.modelId,
          operation,
          replaced: false
        })
      }
      default: {
        const done = yield* Effect.result(
          addModel(h.management, client, { selector: "", modelId: "", ...req }, yield* h.actor)
        )
        if (Result.isFailure(done)) return yield* fail(done.failure)
        const { added: a, operation } = done.success
        return reply.json(200, {
          displayName: specName(a.model),
          files: a.entry.weights.map((f) => ({ path: f.path, sha256: f.sha256, sizeBytes: f.size })),
          kind: a.entry.kind,
          modelId: a.model.modelId,
          operation,
          replaced: a.replaced,
          repo: a.entry.repo,
          revision: a.entry.revision
        })
      }
    }
  })
