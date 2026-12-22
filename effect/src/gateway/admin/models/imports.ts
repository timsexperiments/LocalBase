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
import { Effect, Result } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { authenticated, can, type Principal } from "../../../auth/auth.ts"
import { marshalPlan } from "../../../acquire/plan.ts"
import { loadProfiles, publicProfile } from "../../../acquire/profiles.ts"
import { hostCodec, installLabel, installOf } from "../../../backends/host.ts"
import { recommendationCodec, type Selection, selectionCodec } from "../../../backends/routing.ts"
import {
  cancelImport,
  chooseBackend,
  type ImportRequest,
  resetBackendChoice,
  resolveImport,
  startImport
} from "../../../library/imports.ts"
import { marshalJob } from "../../../library/jobs.ts"
import { type Library, NotFoundError } from "../../../library/library.ts"
import * as J from "../../../models/json.ts"
import { Refused, type Unavailable } from "../../../shared/refusal.ts"
import * as ApiError from "../../httpx/errors.ts"
import { managementFailureResponse, readManagement, onlyFields, strictDecode } from "../../httpx/management.ts"
import type { Handler } from "./handler.ts"
import { raw, Reply } from "./json.ts"

type Req = HttpServerRequest.HttpServerRequest
type Response = HttpServerResponse.HttpServerResponse

const strings = J.slice(J.string)

/** A list, or null when it is empty. */
const appended = (xs: ReadonlyArray<string>) => (xs.length === 0 ? null : raw(J.marshal(xs, strings)))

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
    const host = l.host()
    const backends = l.registry.all().map((d) => ({
      adapter: d.adapter,
      automatic: d.automatic === undefined || d.automatic,
      automaticTasks: raw(J.marshal(d.automaticTasks, strings)),
      builtIn: d.builtIn,
      engine: d.engine,
      id: d.id,
      install: installOf(host, d.id),
      installLabel: installLabel(host, d.id),
      name: d.name,
      notes: d.notes,
      tasks: raw(J.marshal(d.tasks, strings))
    }))
    return reply.noStore(200, {
      backends,
      host: raw(J.marshal(host, hostCodec)),
      skipped: appended(l.registry.skipped())
    })
  })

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
        return reply.noStore(200, { model: id, selection: raw(J.marshal(sel.success, selectionCodec)) })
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
    const in_ = strictDecode(body.success, {
      action: "string",
      model: "string",
      backendId: "string",
      variantId: "string"
    })
    const action = typeof in_?.["action"] === "string" ? in_["action"] : ""
    const model = typeof in_?.["model"] === "string" ? in_["model"] : ""
    const backendId = typeof in_?.["backendId"] === "string" ? in_["backendId"] : ""
    const variantId = typeof in_?.["variantId"] === "string" ? in_["variantId"] : ""
    if (
      in_ === undefined ||
      (action !== "set" && action !== "reset") ||
      model === "" ||
      (action === "set" && backendId === "")
    ) {
      return reply.error(ApiError.badRequest("Expected {action: set|reset, model, backendId (for set), variantId?}."))
    }
    const actor = yield* h.actor
    const change =
      action === "set" ? chooseBackend(l, model, backendId, variantId, actor) : resetBackendChoice(l, model, actor)
    return answer(model, yield* Effect.result(change))
  })

const IMPORT_FIELDS = {
  action: "string",
  job: "string",
  source: "string",
  files: "strings",
  revision: "string",
  sha256: "string",
  authProfile: "string",
  task: "string",
  backend: "string",
  id: "string",
  name: "string",
  allowHttp: "bool",
  confirmCustomSource: "bool"
} as const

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
    const in_ = strictDecode(text, IMPORT_FIELDS)
    if (in_ === undefined) {
      return reply.error(ApiError.badRequest("Expected {action: resolve|start, source, ...} or {action: cancel, job}."))
    }
    const s = (k: string): string => (typeof in_[k] === "string" ? (in_[k] as string) : "") // typed by strictDecode
    const b = (k: string): boolean => in_[k] === true
    const files = Array.isArray(in_["files"]) ? (in_["files"] as Array<string>) : [] // "strings" decodes to string[]
    const action = s("action")
    const actor = yield* h.actor
    const failed = (e: Refused | Unavailable) => {
      if (!(e instanceof Refused)) return reply.error(ApiError.serviceUnavailable(e.service))
      if (e.status === 429) reply.set("Retry-After", "5")
      return reply.refused(e)
    }
    if (action === "cancel") {
      if (s("job") === "" || !onlyFields(text, "job")) {
        return reply.error(ApiError.badRequest("Expected {action: cancel, job}.", "job"))
      }
      const cancelled = yield* Effect.result(cancelImport(l, s("job"), actor))
      if (Result.isFailure(cancelled)) return failed(cancelled.failure)
      const job = l.job(s("job"))
      return reply.noStore(200, job === undefined ? null : raw(marshalJob(job)))
    }
    if ((action !== "resolve" && action !== "start") || s("source") === "") {
      return reply.error(ApiError.badRequest("Expected {action: resolve|start, source, ...} or {action: cancel, job}."))
    }
    const request: ImportRequest = {
      source: s("source"),
      files,
      revision: s("revision"),
      sha256: s("sha256"),
      authProfile: s("authProfile"),
      allowHttp: b("allowHttp"),
      id: s("id"),
      name: s("name"),
      task: s("task"),
      confirmed: b("confirmCustomSource")
    }
    if (action === "resolve") {
      const resolved = yield* Effect.result(resolveImport(l, request, s("backend")))
      if (Result.isFailure(resolved)) return failed(resolved.failure)
      return reply.noStore(200, {
        plan: raw(marshalPlan(resolved.success)),
        recommendation: raw(J.marshal(l.preview(resolved.success), recommendationCodec))
      })
    }
    const started = yield* Effect.result(startImport(l, request, s("backend"), actor))
    if (Result.isFailure(started)) return failed(started.failure)
    return reply.noStore(202, { job: started.success.job, plan: raw(marshalPlan(started.success.plan)) })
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
        origins: raw(J.marshal(x.origins, strings)),
        headerNames: x.headerNames
      }))
    })
  })
