// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Admin APIs for model import and backend selection (imports.go, DESIGN §12.6):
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
import { checkSpace } from "../../../acquire/limits.ts"
import { CUSTOM_SOURCE_WARNING, marshalPlan, type Plan } from "../../../acquire/plan.ts"
import { RefusedError } from "../../../acquire/client.ts"
import { loadProfiles, publicProfile } from "../../../acquire/profiles.ts"
import { resolve } from "../../../acquire/resolve.ts"
import { backendChangedEvent } from "../../../audit/audit.ts"
import { hostCodec, installLabel, installOf } from "../../../backends/host.ts"
import { recommendationCodec, type Selection, selectionCodec } from "../../../backends/routing.ts"
import { ImportRunningError, ImportsBusyError, marshalJob } from "../../../library/jobs.ts"
import { type Library, NotFoundError } from "../../../library/library.ts"
import * as J from "../../../models/gojson.ts"
import { TASKS } from "../../../models/model.ts"
import { boundedText } from "../../../obs/event.ts"
import { withOperation } from "../../../lease/lease.ts"
import * as ApiError from "../../httpx/errors.ts"
import { managementFailureResponse, readManagement, onlyFields, strictDecode } from "../../httpx/management.ts"
import type { Handler } from "./handler.ts"
import { raw, Reply } from "./json.ts"

type Req = HttpServerRequest.HttpServerRequest
type Response = HttpServerResponse.HttpServerResponse

const strings = J.slice(J.string)

/** A list as Go writes a []string built by append: null when nothing was appended. */
const appended = (xs: ReadonlyArray<string>) => (xs.length === 0 ? null : raw(J.marshal(xs, strings)))

/** adminPrincipal: the caller, or the 401 or 403 to answer with. */
const adminPrincipal = (h: Handler, reply: Reply, permission: string) =>
  Effect.gen(function* () {
    const p = yield* h.caller
    if (!authenticated(p)) return reply.error(yield* ApiError.unauthorizedHere)
    if (!can(p, permission)) return reply.error(yield* ApiError.forbiddenHere)
    return p
  })

const isPrincipal = (v: Principal | Response): v is Principal => "permissions" in v

/** libraryOr503: the library, or the 503 of a gateway without one. */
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
    const sel = yield* Effect.result(
      withOperation(
        h.opts.root.dir,
        "update runtime configuration",
        action === "set" ? l.setBackend(model, backendId, variantId) : l.resetBackend(model)
      )
    )
    return answer(model, sel)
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
      // json.Marshal written as it is: no trailing newline.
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
    if (s("action") === "cancel") {
      if (s("job") === "" || !onlyFields(text, "job")) {
        return reply.error(ApiError.badRequest("Expected {action: cancel, job}.", "job"))
      }
      if (!l.cancelImport(s("job"))) {
        return reply.fail(404, "invalid_request_error", "import_not_found", "No import with that id.", "job")
      }
      const job = l.job(s("job"))
      return reply.noStore(200, job === undefined ? null : raw(marshalJob(job)))
    }
    if ((s("action") !== "resolve" && s("action") !== "start") || s("source") === "") {
      return reply.error(ApiError.badRequest("Expected {action: resolve|start, source, ...} or {action: cancel, job}."))
    }
    if (s("task") !== "" && !TASKS.includes(s("task"))) return reply.error(ApiError.badRequest("Unknown task."))
    const backend = s("backend")
    if (backend !== "" && backend !== "auto" && l.registry.get(backend) === undefined) {
      return reply.error(ApiError.badRequest("That backend is not registered."))
    }
    const cfg = yield* Effect.result(h.opts.store.loadConfig())
    const token = Result.isSuccess(cfg) ? cfg.success.hfToken : ""
    const allowPrivate = yield* h.opts.store.privateImportsAllowed()
    const allowLocal = yield* h.opts.store.localPathImportsAllowed()
    const resolved = yield* Effect.result(
      resolve(h.opts.root.dir, {
        source: s("source"),
        files,
        revision: s("revision"),
        sha256: s("sha256"),
        authProfile: s("authProfile"),
        allowHttp: b("allowHttp"),
        id: s("id"),
        name: s("name"),
        task: s("task"),
        hfToken: token,
        allowPrivate,
        allowLocal,
        confirmed: b("confirmCustomSource")
      })
    )
    if (Result.isFailure(resolved)) {
      const err = resolved.failure
      if (err instanceof RefusedError) return reply.fail(403, "invalid_request_error", err.code, err.message, "source")
      return reply.fail(400, "invalid_request_error", "import_unresolved", boundedText(err.message, 1024))
    }
    const plan: Plan = resolved.success
    if (s("action") === "resolve") {
      return reply.noStore(200, {
        plan: raw(marshalPlan(plan)),
        recommendation: raw(J.marshal(l.preview(plan), recommendationCodec))
      })
    }
    if (plan.choices.length > 0) {
      return reply.fail(
        400,
        "invalid_request_error",
        "import_choose_file",
        "The repository has several weight files; choose one."
      )
    }
    if (plan.custom && !b("confirmCustomSource")) {
      return reply.fail(400, "invalid_request_error", "custom_source_unconfirmed", CUSTOM_SOURCE_WARNING)
    }
    if (plan.task === "") {
      return reply.fail(400, "invalid_request_error", "import_task_required", "Choose what the model does.")
    }
    const space = yield* Effect.result(checkSpace(h.opts.root.dir, plan))
    if (Result.isFailure(space) && space.failure instanceof RefusedError) {
      return reply.fail(507, "invalid_request_error", space.failure.code, space.failure.message)
    }
    const started = yield* Effect.result(l.startImport(plan, backend))
    if (Result.isFailure(started)) {
      const err = started.failure
      if (err instanceof ImportsBusyError) {
        reply.set("Retry-After", "5")
        return reply.fail(429, "rate_limit_error", "import_busy", err.message)
      }
      if (err instanceof ImportRunningError)
        return reply.fail(409, "invalid_request_error", "import_running", err.message)
      return reply.error(ApiError.serviceUnavailable("Model management"))
    }
    if (backend !== "" && backend !== "auto") {
      const actor = h.opts.auditActor !== undefined ? yield* h.opts.auditActor : { kind: p.kind, id: p.id }
      const e = backendChangedEvent(actor, "import", plan.id, backend)
      yield* Effect.logInfo(e.message).pipe(Effect.annotateLogs(Object.fromEntries(e.attrs)))
    }
    return reply.noStore(202, { job: started.success, plan: raw(marshalPlan(plan)) })
  })

/** authProfilesAPI: auth profiles' ids, origins and header names. Header values never leave the credential file. */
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
