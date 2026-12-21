// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The audit of changes through admin routes (internal/gateway/audit.go, audit_routes.go): each change,
 * and each one refused, as one line of ids (who, what action, what target), never emails, names,
 * secrets, key material or request bodies. What a refused request can put in the log is whatever the
 * caller sent, so only what can't hold anything else gets through.
 */
import { Effect } from "effect"
import type * as Scope from "effect/Scope"
import { HttpServerRequest, type HttpServerResponse } from "effect/http"
import { backendChangedEvent } from "../audit/audit.ts"
import { Sampler } from "../obs/sampler.ts"
import { utf8Text } from "./httpx/gojson.ts"
import { validJSON } from "./httpx/management.ts"
import { MAX_MANAGEMENT_BODY } from "./httpx/management.ts"
import { withChangeNote } from "./httpx/unchanged.ts"
import { pathOf } from "./browser/paths.ts"
import { pathUnescape } from "./mux.ts"

export type Request = HttpServerRequest.HttpServerRequest
export type Response = HttpServerResponse.HttpServerResponse
export type Route = Effect.Effect<Response, never, Request | Scope.Scope>

/** What a refused request can put in the log: an action word and a key id. */
export const AUDIT_ACTION_RE = /^[a-z][a-z-]{0,39}$/
export const AUDIT_KEY_ID_RE = /^key_[0-9a-f-]{36}$/
/** What a change's target can be in the log; a refused request's must also name something this gateway knows. */
export const AUDIT_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/

export const CHANGE_AUDIT_EVERY_MS = 60_000
export const CHANGE_AUDIT_BURST = 20
/** How many actors a summary names; a change by anyone after those is in other_actors_count. */
export const CHANGE_AUDIT_ACTORS = 5

/** What a request changes, in ids only. */
export interface AuditedChange {
  readonly action: string
  readonly targetKind: string
  readonly targetId: string
}

/** What a describer reads of a request: its method and (unescaped) path. */
export interface RequestLine {
  readonly method: string
  readonly path: string
  /** Go's URL.EscapedPath(). */
  readonly escapedPath: string
}

/**
 * Names a request's change from its path and bounded copies of its body and response, or says it
 * changes nothing (undefined). It reads named fields only.
 */
export type ChangeDescriber = (r: RequestLine, body: Uint8Array, response: Uint8Array) => AuditedChange | undefined

type FieldSpec = { readonly [name: string]: "string" | "strings" | FieldSpec }

/**
 * json.Unmarshal into a struct of these fields, as far as it gets: text that isn't one JSON value
 * fills nothing; keys match exactly or case-insensitively; a field whose value has the wrong type is
 * skipped, the rest still filled.
 */
export const goFields = (input: Uint8Array | string, spec: FieldSpec): Record<string, unknown> => {
  const text = typeof input === "string" ? input : utf8Text(input)
  if (!validJSON(text)) return {}
  return fill(JSON.parse(text), spec)
}

const fill = (v: unknown, spec: FieldSpec): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  if (typeof v !== "object" || v === null || Array.isArray(v)) return out
  const names = Object.keys(spec)
  for (const [key, value] of Object.entries(v)) {
    const name = names.find((n) => n === key) ?? names.find((n) => n.toLowerCase() === key.toLowerCase())
    if (name === undefined || value === null) continue
    const kind = spec[name]
    if (kind === "string") {
      if (typeof value === "string") out[name] = value
    } else if (kind === "strings") {
      if (Array.isArray(value) && value.every((s) => typeof s === "string")) out[name] = value
    } else if (kind !== undefined) {
      if (typeof value === "object" && !Array.isArray(value)) out[name] = fill(value, kind)
    }
  }
  return out
}

const str = (v: unknown): string => (typeof v === "string" ? v : "")

/** The error code of a refusal: this gateway's own words. */
export const auditReason = (response: Uint8Array): string => {
  const e = goFields(response, { error: { code: "string" } })["error"]
  return typeof e === "object" && e !== null ? str((e as Record<string, unknown>)["code"]) : ""
}

/** The permissions a key has after a change, from this gateway's own (already validated) response. */
export const auditScopes = (response: Uint8Array): string | undefined => {
  const text = utf8Text(response)
  if (!validJSON(text)) return undefined
  const key = goFields(text, { key: { scopes: "strings" } })["key"]
  if (typeof key !== "object" || key === null) return undefined
  const scopes = (key as Record<string, unknown>)["scopes"]
  return Array.isArray(scopes) ? scopes.join(",") : ""
}

/** What an admin change changed, by id. */
export const auditTarget = (
  action: string,
  keyId: string,
  registrationId: string,
  upsertId: string,
  response: Uint8Array
): readonly [string, string] => {
  const out = goFields(response, { user: { id: "string" }, key: { id: "string" }, policyRevision: "string" })
  const obj = (v: unknown) => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined)
  const key = obj(out["key"])
  const user = obj(out["user"])
  if (key !== undefined) return ["api-key", str(key["id"])]
  if (keyId !== "") return ["api-key", keyId]
  if (user !== undefined) return ["user", str(user["id"])]
  switch (action) {
    case "apply-policy":
    case "clear-policy":
      return ["policy", str(out["policyRevision"])]
    case "remove-registration":
      return ["registration", registrationId]
    case "upsert-oidc":
    case "upsert-github":
    case "upsert-magic-link":
      return ["registration", upsertId]
    case "configure-cloudflare":
    case "disable":
      return ["provider", "browser-access"]
    case "configure-email-delivery":
    case "disable-email-delivery":
      return ["email-delivery", "smtp"]
  }
  return ["", ""]
}

/** What a summary says. */
export interface HeldChanges {
  readonly count: number
  readonly others: number
  readonly areas: string
  readonly actors: string
}

const NONE: HeldChanges = { count: 0, others: 0, areas: "", actors: "" }

/**
 * One budget for every limited area, with a count of what was held back in each and by whom. Its size
 * can't depend on a request: its area keys are the table's names, and it names at most
 * CHANGE_AUDIT_ACTORS actors between summaries.
 */
export class ChangeLimiter {
  readonly sampler = new Sampler(CHANGE_AUDIT_EVERY_MS, CHANGE_AUDIT_BURST)
  private held = new Map<string, number>()
  private actors = new Map<string, number>()
  private others = 0

  allow(now: number, area: string, actor: string): boolean {
    if (this.sampler.allow(now)) return true
    this.held.set(area, (this.held.get(area) ?? 0) + 1)
    if (actor !== "" && (this.actors.has(actor) || this.actors.size < CHANGE_AUDIT_ACTORS)) {
      this.actors.set(actor, (this.actors.get(actor) ?? 0) + 1)
    } else {
      this.others++
    }
    return false
  }

  /** What has been held back, once an interval has ended. */
  flush(now: number): HeldChanges {
    if (this.sampler.flush(now) === 0) return NONE
    return this.take()
  }

  /** Everything held back, the open interval's too: for the end. */
  drain(now: number): HeldChanges {
    this.sampler.drain(now)
    return this.take()
  }

  private take(): HeldChanges {
    const list = (m: ReadonlyMap<string, number>) =>
      [...m.entries()]
        .map(([name, n]) => `${name}=${n}`)
        .sort()
        .join(",")
    let count = 0
    for (const n of this.held.values()) count += n
    const out = { count, others: this.others, areas: list(this.held), actors: list(this.actors) }
    this.held = new Map()
    this.actors = new Map()
    this.others = 0
    return out
  }
}

/** How a summary names who made a change: the principal's id, or its kind when it has none. */
export const auditActorLabel = (kind: string, id: string): string => {
  const label = id === "" ? kind : id
  return AUDIT_TARGET_RE.test(label) ? label : ""
}

/** What the audit needs from the gateway. */
export interface AuditHost {
  /** Who made a request: never resolved twice. */
  readonly auditActor: Effect.Effect<{ readonly kind: string; readonly id: string }, never, Request>
  /** The catalog knows this model (a refused change's target must name something known). */
  readonly knownModel: (id: string) => boolean
  readonly refusedAudit: Sampler
  readonly changeAudit: ChangeLimiter
  /** Counts a change refused on an audited route for a request with no credential. */
  readonly countAnonymousAdminRefusal: () => void
  /** The audited request's body as the handler reads it: calls tap with each piece, until the returned stop. */
  readonly tapBody: (tap: (chunk: Uint8Array) => void) => Effect.Effect<() => void>
}

type Level = "info" | "warn" | "error"

/** Logs one line at level with these attributes (the obs handler writes them as Go's slog). */
export const logAt = (level: Level, message: string, attrs: Record<string, unknown>): Effect.Effect<void> => {
  const log = level === "error" ? Effect.logError : level === "warn" ? Effect.logWarning : Effect.logInfo
  return log(message).pipe(Effect.annotateLogs(attrs))
}

/** The first n bytes written to it, the rest accepted and dropped (limitedWriter). */
class Bounded {
  private chunks: Array<Uint8Array> = []
  private left: number
  constructor(n: number) {
    this.left = n
  }
  add = (b: Uint8Array): void => {
    if (this.left <= 0) return
    const keep = b.subarray(0, this.left)
    this.chunks.push(keep.slice())
    this.left -= keep.length
  }
  bytes(): Uint8Array {
    return Buffer.concat(this.chunks)
  }
}

/** The start of a response's body, for naming the target: the first 64 KiB of a byte body. */
const responseBytes = (r: Response): Uint8Array => {
  const b = r.body
  if (b._tag === "Uint8Array") return b.body.subarray(0, 64 << 10)
  return new Uint8Array(0)
}

/** Runs next with what it reads of the body copied (bounded), and returns its answer and the copy. */
const withBodyCopy = (
  host: AuditHost,
  next: Route
): Effect.Effect<readonly [Response, Uint8Array], never, Request | Scope.Scope> =>
  Effect.gen(function* () {
    const seen = new Bounded(MAX_MANAGEMENT_BODY + 1)
    const stop = yield* host.tapBody(seen.add)
    const response = yield* next.pipe(Effect.ensuring(Effect.sync(stop)))
    return [response, seen.bytes()] as const
  })

/** Logs a refused change, a few a minute. id is already known to be safe to log. */
const auditRefused = (
  host: AuditHost,
  area: string,
  action: string,
  actorKind: string,
  actorId: string,
  targetKind: string,
  id: string,
  status: number,
  response: Uint8Array
): Effect.Effect<void> => {
  if (actorKind === "" || actorKind === "anonymous") {
    host.countAnonymousAdminRefusal()
    return Effect.void // anyone can send these, so they're counted, not audited
  }
  const now = Date.now()
  if (!host.refusedAudit.allow(now)) return Effect.void
  return logAt("warn", "Administration change refused.", {
    event: `audit.${area}-refused`,
    action: AUDIT_ACTION_RE.test(action) ? action : "",
    actor_kind: actorKind,
    actor_id: actorId,
    target_kind: targetKind,
    target_id: id,
    status,
    reason: auditReason(response),
    held_back: host.refusedAudit.flush(now)
  })
}

/** A request the client abandoned or never finished was not refused. */
const refusal = (status: number, methodNotAllowed: boolean): boolean =>
  status >= 400 && status < 500 && status !== 408 && status !== 499 && !(methodNotAllowed && status === 405)

/**
 * Logs each change (POST) through an admin route, and each one refused: the action, who made it, what
 * it changed and, for a key, the permissions it now has; for a refusal, the status and the reason.
 *
 * A change runs to the end, its line included, even when the client goes away: as Go's handler, which
 * is never stopped, only told through its request's context (here, the exchange's signal). Otherwise a
 * change could be made and the line that records it never written.
 */
export const audited =
  (host: AuditHost, area: string) =>
  (next: Route): Route =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      if (request.method !== "POST") return yield* next
      return yield* Effect.uninterruptible(auditChange(host, area, next))
    })

const auditChange = (host: AuditHost, area: string, next: Route): Route =>
  Effect.gen(function* () {
    const { value, unchanged } = yield* withChangeNote(withBodyCopy(host, next))
    const [response, seen] = value
    const status = response.status
    const body = responseBytes(response)
    const refused = refusal(status, false)
    if (!refused && (status >= 300 || unchanged)) return response // a change that changed nothing writes no line
    const inFields = goFields(seen, {
      action: "string",
      model: "string",
      backendId: "string",
      keyId: "string",
      registrationId: "string",
      registration: { id: "string" }
    })
    const action = str(inFields["action"])
    if (!refused && (action === "" || action === "test-policy" || action === "test-email-delivery")) return response
    const reg = inFields["registration"]
    const upsertId = typeof reg === "object" && reg !== null ? str((reg as Record<string, unknown>)["id"]) : ""
    let [kind, id] = auditTarget(action, str(inFields["keyId"]), str(inFields["registrationId"]), upsertId, body)
    if (area === "model-backend") {
      kind = "model"
      id = str(inFields["model"])
    }
    const actor = yield* host.auditActor
    if (refused && (actor.kind === "" || actor.kind === "anonymous")) {
      host.countAnonymousAdminRefusal()
      return response // anyone can send these, so they're counted, not audited
    }
    if (refused) {
      if (!AUDIT_KEY_ID_RE.test(id)) id = ""
      yield* auditRefused(host, area, action, actor.kind, actor.id, kind, id, status, body)
      return response
    }
    if (area === "model-backend") {
      const backend = action === "set" ? str(inFields["backendId"]) : "" // the handler has checked it is registered
      const e = backendChangedEvent(actor, action, str(inFields["model"]), backend)
      yield* logAt("info", e.message, Object.fromEntries(e.attrs))
      return response
    }
    const attrs: Record<string, unknown> = {
      event: `audit.${area}-changed`,
      action,
      actor_kind: actor.kind,
      actor_id: actor.id,
      target_kind: kind,
      target_id: id
    }
    const scopes = auditScopes(body)
    if (scopes !== undefined) attrs["scopes"] = scopes
    yield* logAt("info", "Administration change.", attrs)
    return response
  })

/** Says what was counted rather than logged, and whose. Nothing is dropped unmentioned. */
export const changeSummary = (held: HeldChanges): Effect.Effect<void> =>
  held.count > 0
    ? logAt("warn", "Changes were counted rather than logged.", {
        event: "audit.changes-summary",
        count: held.count,
        areas: held.areas,
        actors: held.actors,
        other_actors_count: held.others,
        interval_seconds: Math.floor(CHANGE_AUDIT_EVERY_MS / 1000)
      })
    : Effect.void

/**
 * Logs each change (POST, PUT, PATCH, DELETE) through a route, up to CHANGE_AUDIT_BURST a minute
 * across all such routes, counting the rest by area, and each one refused as {@link audited} does.
 * The line is written when the handler returns: a long job's line says it was accepted.
 */
export const auditedRoute =
  (host: AuditHost, area: string, describe: ChangeDescriber) =>
  (next: Route): Route =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      switch (request.method) {
        case "POST":
        case "PUT":
        case "PATCH":
        case "DELETE":
          break
        default:
          return yield* next
      }
      // As audited: a change runs to the end, its line included.
      return yield* Effect.uninterruptible(auditRouteChange(host, area, describe, request, next))
    })

const auditRouteChange = (
  host: AuditHost,
  area: string,
  describe: ChangeDescriber,
  request: Request,
  next: Route
): Route =>
  Effect.gen(function* () {
    const [response, seen] = yield* withBodyCopy(host, next)
    const status = response.status
    const body = responseBytes(response)
    // A method the route doesn't have asked to change nothing; an abandoned request wasn't refused.
    const refused = refusal(status, true)
    if (status >= 300 && !refused) return response
    const described = describe(
      { method: request.method, path: pathOf(request.url), escapedPath: escapedPathOf(request.url) },
      seen,
      body
    )
    if (described === undefined) return response
    const change = {
      action: AUDIT_ACTION_RE.test(described.action) ? described.action : "",
      targetKind: described.targetKind,
      targetId: AUDIT_TARGET_RE.test(described.targetId) ? described.targetId : ""
    }
    const actor = yield* host.auditActor
    if (refused) {
      const id = change.targetKind === "model" && host.knownModel(change.targetId) ? change.targetId : ""
      yield* auditRefused(host, area, change.action, actor.kind, actor.id, change.targetKind, id, status, body)
      return response
    }
    const now = Date.now()
    if (!host.changeAudit.allow(now, area, auditActorLabel(actor.kind, actor.id))) return response
    yield* changeSummary(host.changeAudit.flush(now))
    yield* logAt("info", "Administration change.", {
      event: `audit.${area}-changed`,
      action: change.action,
      actor_kind: actor.kind,
      actor_id: actor.id,
      target_kind: change.targetKind,
      target_id: change.targetId
    })
    return response
  })

/** The model id in a /_localbase/models/{id}{suffix} path, unescaped ("" when it doesn't unescape). */
export const modelIdFromPath = (escapedPath: string, suffix: string): string => {
  let raw = escapedPath.startsWith("/_localbase/models/")
    ? escapedPath.slice("/_localbase/models/".length)
    : escapedPath
  if (raw.endsWith(suffix)) raw = raw.slice(0, raw.length - suffix.length)
  return pathUnescape(raw) ?? ""
}

/** The escaped path of a request's URL (Go's URL.EscapedPath). */
export const escapedPathOf = (url: string): string => {
  const q = url.indexOf("?")
  return q < 0 ? url : url.slice(0, q)
}

/** Sends a model's unload and placement changes to their own areas. */
export const auditedModelRoute =
  (host: AuditHost) =>
  (next: Route): Route => {
    const unload = auditedRoute(host, "unload", (r) =>
      r.method === "POST"
        ? { action: "unload", targetKind: "model", targetId: modelIdFromPath(r.escapedPath, "/unload") }
        : undefined
    )(next)
    const placement = auditedRoute(host, "placement", (r) =>
      r.method === "PUT" || r.method === "DELETE"
        ? {
            action: r.method === "DELETE" ? "clear" : "set",
            targetKind: "model",
            targetId: modelIdFromPath(r.escapedPath, "/placement")
          }
        : undefined
    )(next)
    return Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const path = escapedPathOf(request.url)
      if (path.endsWith("/unload")) return yield* unload
      if (path.endsWith("/placement")) return yield* placement
      return yield* next
    })
  }

export const modelsChange: ChangeDescriber = (_r, body) => {
  const f = goFields(body, { modelId: "string", action: "string" }) // a body that doesn't parse is a refusal with no target
  return { action: str(f["action"]), targetKind: "model", targetId: str(f["modelId"]) }
}

export const defaultModelsChange: ChangeDescriber = (_r, body) => {
  const models = goFields(body, { models: "strings" })["models"]
  const first = Array.isArray(models) && typeof models[0] === "string" ? models[0] : ""
  return { action: "set", targetKind: "model", targetId: first }
}

export const importsChange: ChangeDescriber = (_r, body, response) => {
  const f = goFields(body, { action: "string", job: "string" })
  const action = str(f["action"])
  if (action === "resolve") return undefined // only looks
  let job = str(f["job"])
  if (action === "start") job = str(goFields(response, { job: "string" })["job"]) // a refusal has no job
  return { action, targetKind: "import-job", targetId: job }
}

export const discoveryChange: ChangeDescriber = (_r, body, response) => {
  const action = str(goFields(body, { action: "string" })["action"])
  if (action === "search" || action === "preview") return undefined // only look
  const modelId = str(goFields(response, { modelId: "string" })["modelId"]) // a refusal has no model
  return { action, targetKind: "model", targetId: modelId }
}

export const hfTokenChange: ChangeDescriber = (_r, body) => {
  const action = str(goFields(body, { action: "string" })["action"]) // and nothing else: the token is in this body
  if (action === "validate") return undefined
  return { action, targetKind: "hf-token", targetId: "" }
}

export const voicesChange: ChangeDescriber = (r, _body, response) => {
  const id = r.path.startsWith("/_localbase/voices/") ? r.path.slice("/_localbase/voices/".length) : r.path
  switch (r.method) {
    case "POST":
      return { action: "create", targetKind: "voice", targetId: str(goFields(response, { id: "string" })["id"]) }
    case "PATCH":
      return { action: "rename", targetKind: "voice", targetId: id }
    case "DELETE":
      return { action: "delete", targetKind: "voice", targetId: id }
  }
  return undefined
}

/** Doesn't name the name: it is free text. */
export const computerNameChange: ChangeDescriber = () => ({ action: "set", targetKind: "computer-name", targetId: "" })
