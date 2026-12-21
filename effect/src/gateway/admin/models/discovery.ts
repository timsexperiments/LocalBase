// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * POST /_localbase/model-discovery (discovery.go, models:manage): the admin UI's Hugging Face search,
 * repository preview, add, and install of a published recipe (TS runDiscoveryRequest). Hub failures
 * are 502s, bad input 400s; the token never appears in a response.
 */
import { Config, Effect, Result } from "effect"
import { HttpServerRequest, type HttpServerResponse } from "effect/http"
import { authenticated, can } from "../../../auth/auth.ts"
import { loadRoot } from "../../../catalog/feed.ts"
import { name as specName } from "../../../catalog/spec.ts"
import { ADDABLE_KINDS } from "../../../hub/classify.ts"
import { Client, repoUrl } from "../../../hub/client.ts"
import { addFromHub, ConflictError, discover, previewRepository } from "../../../hub/discovery.ts"
import { HubError, InvalidRepoError } from "../../../hub/reference.ts"
import * as ApiError from "../../httpx/errors.ts"
import { utf8Text } from "../../httpx/gojson.ts"
import { validJSON } from "../../httpx/management.ts"
import { utf16Length } from "../../httpx/timing.ts"
import { type Handler, operationJson } from "./handler.ts"
import { Reply } from "./json.ts"
import { contentLength, readUpTo } from "./management.ts"

/** A discovery request (discoveryRequest). */
export interface DiscoveryRequest {
  readonly action: string
  readonly query: string
  readonly kind: string
  readonly repo: string
  readonly selector: string
  readonly modelId: string
  readonly install: boolean
}

/** parseDiscovery: the TS discriminated union (strict objects); undefined when the body is not one. */
export const parseDiscovery = (text: string): DiscoveryRequest | undefined => {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined
  const m = raw as Record<string, unknown> // a decoded JSON object
  const str = (k: string, min: number, max: number, required: boolean): string | undefined => {
    if (!Object.hasOwn(m, k)) return required ? undefined : ""
    const v = m[k]
    if (typeof v !== "string") return undefined
    const n = utf16Length(v)
    return n >= min && n <= max ? v : undefined
  }
  const allowed = (...keys: ReadonlyArray<string>) => Object.keys(m).every((k) => keys.includes(k))
  const action = typeof m["action"] === "string" ? m["action"] : ""
  const r = { action, query: "", kind: "", repo: "", selector: "", modelId: "", install: false }
  switch (action) {
    case "search": {
      if (!allowed("action", "query", "kind")) return undefined
      const query = str("query", 0, 200, false)
      if (query === undefined) return undefined
      let kind = "llm"
      if (Object.hasOwn(m, "kind")) {
        const k = m["kind"]
        if (typeof k !== "string" || !ADDABLE_KINDS.includes(k)) return undefined
        kind = k
      }
      return { ...r, query, kind }
    }
    case "preview": {
      if (!allowed("action", "repo")) return undefined
      const repo = str("repo", 3, 200, true)
      return repo === undefined ? undefined : { ...r, repo }
    }
    case "add": {
      if (!allowed("action", "repo", "selector", "modelId", "install")) return undefined
      const repo = str("repo", 3, 200, true)
      const selector = str("selector", 1, 300, false)
      const modelId = str("modelId", 1, 200, false)
      if (repo === undefined || selector === undefined || modelId === undefined) return undefined
      let install = false
      if (Object.hasOwn(m, "install")) {
        const v = m["install"]
        if (typeof v !== "boolean") return undefined
        install = v
      }
      return { ...r, repo, selector, modelId, install }
    }
    case "install-recipe": {
      if (!allowed("action", "modelId")) return undefined
      const modelId = str("modelId", 1, 200, true)
      return modelId === undefined ? undefined : { ...r, modelId }
    }
    default:
      return undefined
  }
}

const UPSTREAM_HUB_RE = /Could not reach|answered \d|not JSON|does not understand/

/** hubTokenOr: the saved token, else HF_TOKEN. */
export const hubTokenOr = (saved: string): Effect.Effect<string> =>
  saved !== "" ? Effect.succeed(saved) : Config.String("HF_TOKEN").pipe(Effect.orElseSucceed(() => ""))

/**
 * discoveryInstall: starts an install and reports its operation, or a failed one with the reason (TS
 * deps.install).
 */
export const discoveryInstall = (h: Handler, modelId: string) =>
  h.runManagement(modelId, "install").pipe(
    Effect.map(operationJson),
    Effect.catch((e) =>
      // A map in Go: its keys sorted.
      Effect.succeed({ action: "install", detail: e.message, state: "failed" })
    )
  )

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
    const text = body === undefined ? undefined : utf8Text(body)
    const req = text === undefined || !validJSON(text) ? undefined : parseDiscovery(text)
    if (req === undefined) return reply.error(ApiError.badRequest("Invalid model discovery payload."))
    const token = yield* hubTokenOr(h.llm.config().hfToken)
    const client = new Client({ root: h.opts.root.dir, token })
    const failure = (status: number, code: string, message: string) =>
      reply.fail(status, "invalid_request_error", code, message)
    const fail = (err: unknown) =>
      Effect.gen(function* () {
        if (err instanceof InvalidRepoError) {
          return failure(400, "validation_failed", "Expected a Hugging Face repository as <org>/<repo>.")
        }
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
    switch (req.action) {
      case "search": {
        const found = yield* Effect.result(discover(client, cat, req.kind, req.query, h.opts.memoryGb, 20, 12))
        if (Result.isFailure(found)) return yield* fail(found.failure)
        return reply.json(200, {
          cached: found.success.cached,
          hits: found.success.hits,
          kind: req.kind,
          query: req.query
        })
      }
      case "preview": {
        const preview = yield* Effect.result(previewRepository(client, cat, req.repo, h.opts.memoryGb))
        if (Result.isFailure(preview)) return yield* fail(preview.failure)
        return reply.json(200, { preview: preview.success, repo: req.repo, url: repoUrl(req.repo) })
      }
      case "install-recipe": {
        const model = cat.byId(req.modelId)
        if (model === undefined) {
          return failure(
            404,
            "model_not_found",
            `"${req.modelId}" is not in this catalog. Update LocalBase or the catalog feed.`
          )
        }
        if (cat.recipeAnnotation(req.modelId) === undefined) {
          return failure(400, "no_recipe", `The catalog feed has no install recipe for "${req.modelId}".`)
        }
        return reply.json(200, {
          displayName: specName(model),
          kind: model.kind,
          modelId: model.modelId,
          operation: yield* discoveryInstall(h, model.modelId),
          replaced: false
        })
      }
      default: {
        const added = yield* Effect.result(addFromHub(client, cat, req.repo, req.selector, req.modelId))
        if (Result.isFailure(added)) return yield* fail(added.failure)
        const a = added.success
        // The runtimes see the new entry: the catalog is reloaded in place.
        const next = yield* Effect.result(loadRoot(h.opts.root.dir))
        if (Result.isSuccess(next)) cat.replace(next.success)
        const operation = req.install ? yield* discoveryInstall(h, a.model.modelId) : null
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
