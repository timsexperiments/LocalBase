// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What the admin routes add to the change log: the target and action of a request, read from its body
 * and answer. A refused request holds whatever the caller sent, so only what can't hold anything else
 * gets through.
 */
import { Effect } from "effect"
import type * as Scope from "effect/Scope"
import { HttpServerRequest, type HttpServerResponse } from "effect/http"
import {
  type Actor,
  AUDIT_KEY_ID_RE,
  AUDIT_TARGET_RE,
  type AuditedChange,
  type ChangeLog
} from "../shared/changeLog.ts"
import { utf8Text } from "./httpx/encode.ts"
import { decodeBody } from "./httpx/json.ts"
import { isObject } from "../shared/guards.ts"
import { MAX_MANAGEMENT_BODY } from "./httpx/management.ts"
import { withChangeNote } from "../shared/unchanged.ts"
import { pathOf } from "./browser/paths.ts"
import { pathUnescape } from "./mux.ts"

export type Request = HttpServerRequest.HttpServerRequest
export type Response = HttpServerResponse.HttpServerResponse
export type Route = Effect.Effect<Response, never, Request | Scope.Scope>

/** What a describer reads of a request: its method and (unescaped) path. */
export interface RequestLine {
  readonly method: string
  readonly path: string
  /** The path of a request URL, still escaped. */
  readonly escapedPath: string
}

/**
 * Names a request's change from its path and bounded copies of its body and response, or says it
 * changes nothing (undefined). It reads named fields only.
 */
export type ChangeDescriber = (r: RequestLine, body: Uint8Array, response: Uint8Array) => AuditedChange | undefined

type FieldSpec = { readonly [name: string]: "string" | "strings" | FieldSpec }

/** The named fields of a JSON object that are there and of the right type; none when the text isn't an object. */
const namedFields = (input: Uint8Array, spec: FieldSpec): Record<string, unknown> =>
  fill(decodeBody(utf8Text(input))?.value, spec)

const fill = (value: unknown, spec: FieldSpec): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  if (!isObject(value)) return out
  for (const [name, kind] of Object.entries(spec)) {
    const v = Object.hasOwn(value, name) ? value[name] : undefined
    if (kind === "string") {
      if (typeof v === "string") out[name] = v
    } else if (kind === "strings") {
      if (Array.isArray(v) && v.every((s) => typeof s === "string")) out[name] = v
    } else if (isObject(v)) out[name] = fill(v, kind)
  }
  return out
}

const str = (v: unknown): string => (typeof v === "string" ? v : "")

/** The error code of a refusal: this gateway's own words. */
export const auditReason = (response: Uint8Array): string => {
  const e = namedFields(response, { error: { code: "string" } })["error"]
  return typeof e === "object" && e !== null ? str((e as Record<string, unknown>)["code"]) : ""
}

/** The permissions a key has after a change, from this gateway's own (already validated) response. */
export const auditScopes = (response: Uint8Array): string | undefined => {
  if (decodeBody(utf8Text(response)) === undefined) return undefined
  const key = namedFields(response, { key: { scopes: "strings" } })["key"]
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
  const out = namedFields(response, { user: { id: "string" }, key: { id: "string" }, policyRevision: "string" })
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

/** What the audit needs from the gateway. */
export interface AuditHost {
  /** Who made a request: never resolved twice. */
  readonly auditActor: Effect.Effect<Actor, never, Request>
  /** The catalog knows this model (a refused change's target must name something known). */
  readonly knownModel: (id: string) => boolean
  readonly changes: ChangeLog
  /** Counts a change refused on an audited route for a request with no credential. */
  readonly countAnonymousAdminRefusal: () => void
  /** The audited request's body as the handler reads it: calls tap with each piece, until the returned stop. */
  readonly tapBody: (tap: (chunk: Uint8Array) => void) => Effect.Effect<() => void>
}

type Level = "info" | "warn" | "error"

/** Logs one line at level with these attributes. */
export const logAt = (level: Level, message: string, attrs: Record<string, unknown>): Effect.Effect<void> => {
  const log = level === "error" ? Effect.logError : level === "warn" ? Effect.logWarning : Effect.logInfo
  return log(message).pipe(Effect.annotateLogs(attrs))
}

/** The first n bytes written to it, the rest accepted and dropped. */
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

/** Logs a refused change, a few a minute. Anyone can send one without a credential, so those are counted. */
const auditRefused = (
  host: AuditHost,
  area: string,
  actor: Actor,
  change: AuditedChange,
  status: number,
  response: Uint8Array
): Effect.Effect<void> => {
  if (actor.kind === "" || actor.kind === "anonymous") {
    host.countAnonymousAdminRefusal()
    return Effect.void
  }
  return host.changes.refused(area, actor, change, status, auditReason(response))
}

/** A request the client abandoned or never finished was not refused. */
const refusal = (status: number, methodNotAllowed: boolean): boolean =>
  status >= 400 && status < 500 && status !== 408 && status !== 499 && !(methodNotAllowed && status === 405)

/**
 * Logs each change (POST) through an admin route, and each one refused: the action, who made it, what it
 * changed and, for a key, the permissions it now has; for a refusal, the status and the reason. With
 * byOperation the operation writes the change's line itself, and only refusals are logged here.
 *
 * A change runs to the end, its line included, even when the client goes away (the handler is told
 * through the exchange's signal). Otherwise a change could be made and its line never written.
 */
export const audited =
  (host: AuditHost, area: string, byOperation = false) =>
  (next: Route): Route =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      if (request.method !== "POST") return yield* next
      return yield* Effect.uninterruptible(auditChange(host, area, byOperation, next))
    })

const auditChange = (host: AuditHost, area: string, byOperation: boolean, next: Route): Route =>
  Effect.gen(function* () {
    const { value, unchanged } = yield* withChangeNote(withBodyCopy(host, next))
    const [response, seen] = value
    const status = response.status
    const body = responseBytes(response)
    const refused = refusal(status, false)
    // A change that changed nothing writes no line.
    if (!refused && (byOperation || status >= 300 || unchanged)) return response
    const inFields = namedFields(seen, {
      action: "string",
      model: "string",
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
    if (refused) {
      const change = { action, targetKind: kind, targetId: AUDIT_KEY_ID_RE.test(id) ? id : "" }
      yield* auditRefused(host, area, actor, change, status, body)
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

/**
 * Logs each change (POST, PUT, PATCH, DELETE) through a route, up to CHANGE_AUDIT_BURST a minute
 * across all such routes, counting the rest by area, and each one refused as {@link audited} does.
 * The line is written when the handler returns: a long job's line says it was accepted.
 */
export const auditedRoute =
  (host: AuditHost, area: string, describe: ChangeDescriber, byOperation = false) =>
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
      return yield* Effect.uninterruptible(auditRouteChange(host, area, describe, byOperation, request, next))
    })

const auditRouteChange = (
  host: AuditHost,
  area: string,
  describe: ChangeDescriber,
  byOperation: boolean,
  request: Request,
  next: Route
): Route =>
  Effect.gen(function* () {
    const [response, seen] = yield* withBodyCopy(host, next)
    const status = response.status
    const body = responseBytes(response)
    // A method the route doesn't have asked to change nothing; an abandoned request wasn't refused.
    const refused = refusal(status, true)
    if (!refused && (byOperation || status >= 300)) return response
    const described = describe(
      { method: request.method, path: pathOf(request.url), escapedPath: escapedPathOf(request.url) },
      seen,
      body
    )
    if (described === undefined) return response
    const actor = yield* host.auditActor
    if (!refused) {
      yield* host.changes.changed(area, actor, described)
      return response
    }
    const known =
      described.targetKind === "model" &&
      AUDIT_TARGET_RE.test(described.targetId) &&
      host.knownModel(described.targetId)
    const change = { ...described, targetId: known ? described.targetId : "" }
    yield* auditRefused(host, area, actor, change, status, body)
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

export const escapedPathOf = (url: string): string => {
  const q = url.indexOf("?")
  return q < 0 ? url : url.slice(0, q)
}

/** Sends a model's unload and placement refusals to their own areas; the operations log the changes. */
export const auditedModelRoute =
  (host: AuditHost) =>
  (next: Route): Route => {
    const unload = auditedRoute(
      host,
      "unload",
      (r) =>
        r.method === "POST"
          ? { action: "unload", targetKind: "model", targetId: modelIdFromPath(r.escapedPath, "/unload") }
          : undefined,
      true
    )(next)
    const placement = auditedRoute(
      host,
      "placement",
      (r) =>
        r.method === "PUT" || r.method === "DELETE"
          ? {
              action: r.method === "DELETE" ? "clear" : "set",
              targetKind: "model",
              targetId: modelIdFromPath(r.escapedPath, "/placement")
            }
          : undefined,
      true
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
  const f = namedFields(body, { modelId: "string", action: "string" }) // a body that doesn't parse is a refusal with no target
  return { action: str(f["action"]), targetKind: "model", targetId: str(f["modelId"]) }
}

export const defaultModelsChange: ChangeDescriber = (_r, body) => {
  const models = namedFields(body, { models: "strings" })["models"]
  const first = Array.isArray(models) && typeof models[0] === "string" ? models[0] : ""
  return { action: "set", targetKind: "model", targetId: first }
}

export const importsChange: ChangeDescriber = (_r, body) => {
  const f = namedFields(body, { action: "string", job: "string" })
  const action = str(f["action"])
  if (action === "resolve") return undefined // only looks
  return { action, targetKind: "import-job", targetId: str(f["job"]) }
}

export const discoveryChange: ChangeDescriber = (_r, body) => {
  const action = str(namedFields(body, { action: "string" })["action"])
  if (action === "search" || action === "preview") return undefined // only look
  return { action, targetKind: "model", targetId: "" }
}

export const hfTokenChange: ChangeDescriber = (_r, body) => {
  const action = str(namedFields(body, { action: "string" })["action"]) // and nothing else: the token is in this body
  if (action === "validate") return undefined
  return { action, targetKind: "hf-token", targetId: "" }
}

/** Doesn't name the address: it can say where someone's own server is. */
export const webSearchChange: ChangeDescriber = (_r, body) => {
  const action = str(namedFields(body, { action: "string" })["action"])
  if (action === "test") return undefined
  return { action, targetKind: "web-search", targetId: "" }
}

/** Names a server by its id only: its name, its address and its tools are the business of whoever added it. */
export const toolsChange: ChangeDescriber = (r, body, response) => {
  const [, id = "", part = ""] = r.path.slice("/_localbase/tools".length).split("/")
  const target = { targetKind: "tool-server", targetId: id }
  if (part === "tool") {
    const sent = decodeBody(utf8Text(body))?.value
    if (!isObject(sent)) return undefined
    if (typeof sent["always"] === "boolean")
      return { action: sent["always"] ? "always-allow-tool" : "ask-before-tool", ...target }
    return { action: sent["on"] === true ? "turn-on-tool" : "turn-off-tool", ...target }
  }
  switch (r.method) {
    case "POST":
      return { action: "add", ...target, targetId: str(namedFields(response, { id: "string" })["id"]) }
    case "PATCH":
      return { action: "change", ...target }
    case "DELETE":
      return { action: "remove", ...target }
  }
  return undefined
}

export const voicesChange: ChangeDescriber = (r, _body, response) => {
  const id = r.path.startsWith("/_localbase/voices/") ? r.path.slice("/_localbase/voices/".length) : r.path
  switch (r.method) {
    case "POST":
      return { action: "create", targetKind: "voice", targetId: str(namedFields(response, { id: "string" })["id"]) }
    case "PATCH":
      return { action: "rename", targetKind: "voice", targetId: id }
    case "DELETE":
      return { action: "delete", targetKind: "voice", targetId: id }
  }
  return undefined
}

export const contextSizeChange: ChangeDescriber = () => ({ action: "set", targetKind: "context-size", targetId: "" })

/** Doesn't name the name: it is free text. */
export const computerNameChange: ChangeDescriber = () => ({ action: "set", targetKind: "computer-name", targetId: "" })
