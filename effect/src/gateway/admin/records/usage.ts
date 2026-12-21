// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * /_localbase/usage (internal/gateway/admin/records/usage.go): GET reports usage (a caller's own, or
 * everyone's for those who may see it); POST clears it or changes its settings.
 */
import { Effect } from "effect"
import { HttpServerRequest } from "effect/http"
import { authenticated, can, type Principal } from "../../../auth/auth.ts"
import { queryGet, queryOf } from "../../../auth/web.ts"
import {
  canChange,
  canSeeAll,
  InvalidRetention,
  parseRange,
  parseRFC3339,
  type Query,
  reportJSON,
  ROUTES
} from "../../../usage/usage.ts"
import * as ApiError from "../../httpx/errors.ts"
import { utf8Text } from "../../httpx/gojson.ts"
import { readBounded } from "../../httpx/json.ts"
import { strictDecode } from "../../httpx/management.ts"
import { fail, jsonMap } from "../respond.ts"
import type { Options, Request, Response } from "./options.ts"

const NO_STORE = { "cache-control": "no-store" }

const errorText = (e: unknown): string =>
  typeof e === "object" && e !== null && "message" in e && typeof e.message === "string" ? e.message : String(e)

/** The caller of a change: the CLI by its instance token, or an authenticated principal who may change usage. */
export const changeActor = (
  o: Options,
  needs: (p: Principal) => boolean
): Effect.Effect<{ readonly kind: string; readonly id: string } | Response, never, Request> =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if ((request.headers["x-localbase-instance-token"] ?? "") !== "") {
      if (!(yield* o.localCLI)) return fail(yield* ApiError.unauthorizedHere, NO_STORE)
      return { kind: "cli", id: "" }
    }
    const p = yield* o.caller
    if (!authenticated(p)) return fail(yield* ApiError.unauthorizedHere, NO_STORE)
    if (!needs(p)) return fail(yield* ApiError.forbiddenHere, NO_STORE)
    const owner = o.usagePrincipal(p)
    return { kind: owner.kind, id: owner.id }
  })

const read = (o: Options): Effect.Effect<Response, never, Request> =>
  Effect.gen(function* () {
    const p = yield* o.caller
    if (!authenticated(p)) return fail(yield* ApiError.unauthorizedHere, NO_STORE)
    const usage = o.usage
    if (usage === undefined) return fail(ApiError.notConfigured("Usage"), NO_STORE)
    const bad = (message: string, param: string) => fail(ApiError.badRequest(message, param), NO_STORE)
    const request = yield* HttpServerRequest.HttpServerRequest
    const query = queryOf(request.url)
    let scope = queryGet(query, "scope")
    switch (scope) {
      case "":
        scope = "self"
        break
      case "self":
      case "all":
        break
      default:
        return bad("scope must be self or all.", "scope")
    }
    const own = o.usagePrincipal(p).id
    const principal = queryGet(query, "principal")
    if (scope === "all" || (principal !== "" && principal !== own)) {
      if (!canSeeAll((perm) => can(p, perm))) return fail(yield* ApiError.forbiddenHere, NO_STORE)
    }
    const group = query.get("group") ?? []
    let who = principal
    if (scope === "self") {
      // A caller's own view stays its own, whatever it can see otherwise.
      if (principal !== "" && principal !== own) {
        return bad("scope=self covers your own usage. Use scope=all to name another principal.", "principal")
      }
      who = own
    }
    for (const g of group) {
      if (g !== "principal" && g !== "model" && g !== "route")
        return bad("group must be principal, model or route.", "group")
    }
    const route = queryGet(query, "route")
    if (route !== "" && !ROUTES.includes(route)) return bad("route is not one of the routes usage counts.", "route")
    const range = parseRange(queryGet(query, "range"), queryGet(query, "from"), queryGet(query, "to"), new Date())
    if (range._tag === "Failure") return bad(range.failure.message + ".", "range")
    const q: Query = {
      from: range.success.from,
      to: range.success.to,
      principal: who,
      model: queryGet(query, "model"),
      route,
      group
    }
    const report = yield* Effect.result(usage.report(q))
    if (report._tag === "Failure") {
      yield* Effect.logError("Could not read usage.").pipe(
        Effect.annotateLogs({ event: "usage.read-failed", error: errorText(report.failure) })
      )
      return fail(ApiError.serviceUnavailable("Usage"), NO_STORE)
    }
    return ApiError.json(200, reportJSON({ ...report.success, scope }), NO_STORE)
  })

const change = (o: Options): Effect.Effect<Response, never, Request> =>
  Effect.gen(function* () {
    const actor = yield* changeActor(o, (p) => canChange((perm) => can(p, perm)))
    if (!("kind" in actor)) return actor
    const usage = o.usage
    if (usage === undefined) return fail(ApiError.notConfigured("Usage"), NO_STORE)
    const bad = (message: string, param?: string) => fail(ApiError.badRequest(message, param), NO_STORE)
    const body = yield* Effect.result(readBounded(4096))
    if (body._tag === "Failure") return bad("Invalid usage request.")
    if (body.success.length > 4096) return fail(ApiError.payloadTooLarge(), NO_STORE)
    const text = utf8Text(body.success)
    const fields = strictDecode(text, { action: "string", before: "string", days: "any", enabled: "bool" })
    // *float64: anything but a number (one a float64 holds) fails the decode.
    if (
      fields === undefined ||
      (fields["days"] !== undefined && (typeof fields["days"] !== "number" || !Number.isFinite(fields["days"])))
    ) {
      return bad("Invalid usage request.")
    }
    const action = typeof fields["action"] === "string" ? fields["action"] : ""
    const before = typeof fields["before"] === "string" ? fields["before"] : undefined
    const days = typeof fields["days"] === "number" ? fields["days"] : undefined
    const enabled = typeof fields["enabled"] === "boolean" ? fields["enabled"] : undefined
    let cleared = false
    let done: Effect.Effect<void, unknown>
    switch (action) {
      case "clear": {
        if (days !== undefined || enabled !== undefined) return bad("clear takes only before.")
        let at: Date | undefined
        if (before !== undefined) {
          at = parseRFC3339(before)
          if (at === undefined) return bad("before must be an RFC 3339 time.", "before")
        }
        done = usage.clear(at)
        cleared = true
        break
      }
      case "set-retention": {
        if (days === undefined || before !== undefined || enabled !== undefined || !Number.isInteger(days)) {
          return bad("set-retention takes days, a whole number.", "days")
        }
        const r = yield* Effect.result(usage.setRetention(days))
        if (r._tag === "Failure" && r.failure instanceof InvalidRetention) return bad(r.failure.message + ".", "days")
        done = r._tag === "Failure" ? Effect.fail(r.failure) : Effect.void
        break
      }
      case "set-recording":
        if (enabled === undefined || before !== undefined || days !== undefined) {
          return bad("set-recording takes enabled.", "enabled")
        }
        done = usage.setRecording(enabled)
        break
      default:
        return bad("action must be clear, set-retention or set-recording.", "action")
    }
    const r = yield* Effect.result(done)
    if (r._tag === "Failure") {
      yield* Effect.logError("Could not change usage.").pipe(
        Effect.annotateLogs({ event: "usage.change-failed", error: errorText(r.failure) })
      )
      return fail(ApiError.serviceUnavailable("Usage"), NO_STORE)
    }
    yield* Effect.logInfo("Administration change.").pipe(
      Effect.annotateLogs({ event: "audit.usage-changed", action, actor_kind: actor.kind, actor_id: actor.id })
    )
    const s = usage.settings()
    return jsonMap(
      200,
      { object: "localbase.usage.settings", recording: s.recording, retentionDays: s.retentionDays, cleared },
      NO_STORE
    )
  })

/** usageAPI serves /_localbase/usage. */
export const usageAPI = (o: Options): Effect.Effect<Response, never, Request> =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    switch (request.method) {
      case "GET":
        return yield* read(o)
      case "POST":
        return yield* change(o)
    }
    // Checked here, not by the route table's gate: the 405 carries this handler's Cache-Control.
    return fail(ApiError.methodNotAllowed("GET, POST"), NO_STORE)
  })
