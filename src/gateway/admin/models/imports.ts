// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Admin APIs for model import and backend selection:
 *
 *   GET  /_localbase/backends                 models:read
 *   GET  /_localbase/model-backend?model=ID   models:read
 *   POST /_localbase/model-backend            models:manage  {action: set|reset, model, backendId?, variantId?}
 *   POST /_localbase/model-imports            models:manage  {action: resolve|start|cancel, ...}
 *   GET  /_localbase/model-imports?id=JOB     models:manage
 *   GET  /_localbase/auth-profiles            models:manage
 *
 * Responses never contain header values, tokens or signed URL queries.
 */
import { Effect, Result, Schema } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { authenticated, can, type Principal } from "../../../auth/auth.ts"
import { planValue } from "../../../acquire/plan.ts"
import { loadProfiles, publicProfile } from "../../../acquire/profiles.ts"
import { hostValue } from "../../../backends/host.ts"
import { recommendationValue, type Selection, selectionValue } from "../../../backends/routing.ts"
import {
  cancelImport,
  chooseBackend,
  describeBackends,
  type ImportRequest,
  resolveImport,
  startImport
} from "../../../library/imports.ts"
import { marshalJob } from "../../../library/jobs.ts"
import { type Library, NotFoundError } from "../../../library/library.ts"
import { Refused, type Unavailable } from "../../../shared/refusal.ts"
import * as ApiError from "../../httpx/errors.ts"
import { managementFailureResponse, onlyFields, readManagement } from "../../httpx/management.ts"
import type { Handler } from "./handler.ts"
import { Reply } from "./reply.ts"
import { rawJSON } from "../../../shared/json.ts"
import { bodyReader } from "../../httpx/json.ts"
import { text, texts, flag } from "../../../shared/schema.ts"

type Req = HttpServerRequest.HttpServerRequest
type Response = HttpServerResponse.HttpServerResponse

/** The caller, or the 401 or 403 to answer with. */
const adminPrincipal = (h: Handler, reply: Reply, permission: string) =>
  Effect.gen(function* () {
    const p = yield* h.caller
    if (!authenticated(p)) return reply.error(yield* ApiError.unauthorizedHere)
    if (!can(p, permission)) return reply.error(yield* ApiError.forbiddenHere)
    return p
  })

const isPrincipal = (v: Principal | Response): v is Principal => "permissions" in v

/** The library, or the 503 of a gateway without one. */
const libraryOr = (h: Handler, reply: Reply): Library | Response =>
  h.opts.library ?? reply.error(ApiError.serviceUnavailable("Model management"))

const queryOf = (r: Req): URLSearchParams => new URL(r.url, "http://localhost").searchParams

const isLibrary = (v: Library | Response): v is Library => !HttpServerResponse.isHttpServerResponse(v)

export const backendsAPI = (h: Handler): Effect.Effect<Response, never, Req> =>
  Effect.gen(function* () {
    const reply = new Reply()
    const p = yield* adminPrincipal(h, reply, "models:read")
    if (!isPrincipal(p)) return p
    const l = libraryOr(h, reply)
    if (!isLibrary(l)) return l
    const { backends, host, skipped } = describeBackends(l)
    return reply.noStore(200, { backends, host: hostValue(host), skipped })
  })

const readBackendChange = bodyReader(Schema.Struct({ action: text, model: text, backendId: text, variantId: text }))

export const modelBackendAPI = (h: Handler): Effect.Effect<Response, never, Req> =>
  Effect.gen(function* () {
    const r = yield* HttpServerRequest.HttpServerRequest
    const reply = new Reply()
    const p = yield* adminPrincipal(h, reply, r.method === "POST" ? "models:manage" : "models:read")
    if (!isPrincipal(p)) return p
    const l = libraryOr(h, reply)
    if (!isLibrary(l)) return l
    const answer = (id: string, sel: Result.Result<Selection, unknown>) => {
      if (Result.isSuccess(sel)) {
        return reply.noStore(200, { model: id, selection: selectionValue(sel.success) })
      }
      const err = sel.failure
      if (err instanceof NotFoundError) return reply.error(ApiError.modelNotFound(id))
      return reply.error(ApiError.badRequest(err instanceof Error ? err.message : String(err)))
    }
    if (r.method === "GET") {
      const id = queryOf(r).get("model") ?? ""
      const sel = yield* Effect.result(Effect.flatMap(l.get(id), (e) => l.selection(e)))
      return answer(id, sel)
    }
    const body = yield* Effect.result(readManagement)
    if (Result.isFailure(body)) return managementFailureResponse(body.failure)
    const change = readBackendChange(body.success)
    if (
      change === undefined ||
      (change.action !== "set" && change.action !== "reset") ||
      change.model === "" ||
      (change.action === "set" && change.backendId === "")
    ) {
      return reply.error(ApiError.badRequest("Expected {action: set|reset, model, backendId (for set), variantId?}."))
    }
    const { action, model, backendId, variantId } = change
    const actor = yield* h.actor
    const choice = action === "set" ? { backendId, variantId } : undefined
    return answer(model, yield* Effect.result(chooseBackend(l, model, choice, actor)))
  })

const readImport = bodyReader(
  Schema.Struct({
    action: text,
    job: text,
    source: text,
    files: texts,
    revision: text,
    sha256: text,
    authProfile: text,
    task: text,
    backend: text,
    id: text,
    name: text,
    allowHttp: flag,
    confirmCustomSource: flag
  })
)

export const modelImportsAPI = (h: Handler): Effect.Effect<Response, never, Req> =>
  Effect.gen(function* () {
    const r = yield* HttpServerRequest.HttpServerRequest
    const reply = new Reply()
    const p = yield* adminPrincipal(h, reply, "models:manage")
    if (!isPrincipal(p)) return p
    const l = libraryOr(h, reply)
    if (!isLibrary(l)) return l
    if (r.method === "GET") {
      const job = l.job(queryOf(r).get("id") ?? "")
      if (job === undefined) {
        return reply.fail(404, "invalid_request_error", "import_not_found", "No import with that id.")
      }
      return HttpServerResponse.text(marshalJob(job), {
        status: 200,
        headers: { "cache-control": "no-store" },
        contentType: "application/json"
      })
    }
    const body = yield* Effect.result(readManagement)
    if (Result.isFailure(body)) return managementFailureResponse(body.failure)
    const text = body.success
    const asked = readImport(text)
    if (asked === undefined) {
      return reply.error(ApiError.badRequest("Expected {action: resolve|start, source, ...} or {action: cancel, job}."))
    }
    const { action, job: jobId, source, backend } = asked
    const actor = yield* h.actor
    const failed = (e: Refused | Unavailable) => {
      if (!(e instanceof Refused)) return reply.error(ApiError.serviceUnavailable(e.service))
      if (e.status === 429) reply.set("Retry-After", "5")
      return reply.refused(e)
    }
    if (action === "cancel") {
      if (jobId === "" || !onlyFields(text, "job")) {
        return reply.error(ApiError.badRequest("Expected {action: cancel, job}.", "job"))
      }
      const cancelled = yield* Effect.result(cancelImport(l, jobId, actor))
      if (Result.isFailure(cancelled)) return failed(cancelled.failure)
      const job = l.job(jobId)
      return reply.noStore(200, job === undefined ? null : rawJSON(marshalJob(job)))
    }
    if ((action !== "resolve" && action !== "start") || source === "") {
      return reply.error(ApiError.badRequest("Expected {action: resolve|start, source, ...} or {action: cancel, job}."))
    }
    const request: ImportRequest = {
      source,
      files: asked.files,
      revision: asked.revision,
      sha256: asked.sha256,
      authProfile: asked.authProfile,
      allowHttp: asked.allowHttp,
      id: asked.id,
      name: asked.name,
      task: asked.task,
      confirmed: asked.confirmCustomSource
    }
    if (action === "resolve") {
      const resolved = yield* Effect.result(resolveImport(l, request, backend))
      if (Result.isFailure(resolved)) return failed(resolved.failure)
      return reply.noStore(200, {
        plan: planValue(resolved.success),
        recommendation: recommendationValue(l.preview(resolved.success))
      })
    }
    const started = yield* Effect.result(startImport(l, request, backend, actor))
    if (Result.isFailure(started)) return failed(started.failure)
    return reply.noStore(202, { job: started.success.job, plan: planValue(started.success.plan) })
  })

/** Auth profiles' ids, origins and header names. Header values never leave the credential file. */
export const authProfilesAPI = (h: Handler): Effect.Effect<Response, never, Req> =>
  Effect.gen(function* () {
    const reply = new Reply()
    const p = yield* adminPrincipal(h, reply, "models:manage")
    if (!isPrincipal(p)) return p
    const ps = yield* Effect.result(loadProfiles(h.opts.root.dir))
    if (Result.isFailure(ps)) return reply.error(ApiError.serviceUnavailable("Model management"))
    return reply.noStore(200, {
      profiles: ps.success.profiles.map(publicProfile).map((x) => ({
        id: x.id,
        origins: x.origins,
        headerNames: x.headerNames
      }))
    })
  })
