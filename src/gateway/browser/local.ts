// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a local session or local sign-in owns among the browser paths: redeeming a one-time link, signing
 * out, the session probe and /app/api for a local session, and the local sessions API.
 */
import { Effect, Schema } from "effect"
import { authenticated, can, PERMISSIONS, type Principal } from "../../auth/auth.ts"
import {
  clearLocalSessionCookie,
  consumeLocalLink,
  createLocalSession,
  deleteLocalSession,
  findLocalSession,
  listLocalSessions,
  LOCAL_ONCE_PATH,
  LOCAL_OWNER_ID,
  localCookieToken,
  localFormOK,
  localLinkId,
  localRequest,
  localSameOrigin,
  localSameOriginStream,
  localSessionCookie,
  readLocalToken,
  revokeAllLocal,
  revokeLocalSession
} from "../../auth/local.ts"
import { deny, redirect } from "../../auth/respond.ts"
import { type AuthRequest, formatCookie, header, readBody } from "../../auth/web.ts"
import { localSessionsRevokedEvent } from "../../audit/audit.ts"
import * as ApiError from "../httpx/errors.ts"
import { utf8Text } from "../httpx/encode.ts"
import { Sampler } from "../../obs/sampler.ts"
import { setAuth } from "../httpx/recorder.ts"
import type { Access } from "./browser.ts"
import { isRunEvents, pathOf } from "./paths.ts"
import { bodyReader } from "../httpx/json.ts"
import { text } from "../../shared/schema.ts"

/** Local sign-in's browser pages. The UI provides them; the status is already chosen here. */
export interface LoginPages {
  loginHelp(r: AuthRequest, status: number): Response
  loginOnce(r: AuthRequest): Response
  loginExpired(r: AuthRequest, status: number): Response
  loginTooMany(r: AuthRequest): Response
  /** Says where sign-in lives, for a request to another host name. */
  loginWrongAddress(r: AuthRequest, origin: string): Response
  /** For a person who followed a way in this gateway doesn't offer. */
  loginUnavailable(r: AuthRequest, status: number): Response
  /** For when who someone is couldn't be read: not signed out, not refused. */
  loginBusy(r: AuthRequest): Response
}

/** How many failed redeems a minute a gateway takes. */
export const LOCAL_REDEEM_FAILURES = 10

/** Counts failed redeems: at most LOCAL_REDEEM_FAILURES a minute per gateway. */
export class LocalLimit {
  start = 0
  count = 0

  blocked(now: number): boolean {
    if (now - this.start >= 60_000) {
      this.start = now
      this.count = 0
    }
    return this.count >= LOCAL_REDEEM_FAILURES
  }

  fail(): void {
    this.count++
  }
}

const readRevocation = bodyReader(Schema.Struct({ action: text, id: text }), "ignore")

/** JSON with its keys sorted. */
export const mapResponse = (
  status: number,
  m: Readonly<Record<string, unknown>>,
  headers: Readonly<Record<string, string>> = {}
): Response => {
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(m).sort()) out[k] = m[k]
  return ApiError.jsonResponse(status, out, headers)
}

/** A browser opening a page, as against an API client. */
export const localNavigation = (r: AuthRequest): boolean => header(r.headers, "Accept").includes("text/html")

/** The response with Cache-Control: no-store. */
const noStore = (resp: Response): Response => {
  resp.headers.set("Cache-Control", "no-store")
  return resp
}

/**
 * The request's local session, if it has one and the request passes the loopback rule. Every
 * permission is intentional (auth/local.ts). No identity keeps it out of the lockout rules' count of
 * managers.
 */
export const localPrincipal = (a: Access, r: AuthRequest): Effect.Effect<Principal | undefined> =>
  Effect.gen(function* () {
    const token = localCookieToken(r)
    if (token === "" || !localRequest(r)) return undefined
    const found = yield* Effect.result(findLocalSession(a.opts.store, token))
    if (found._tag === "Failure") {
      yield* a.opts.lookupFailed(r, found.failure)
      return undefined
    }
    if (found.success === undefined) return undefined
    const p: Principal = { kind: "browser-session", id: LOCAL_OWNER_ID, name: "", permissions: [...PERMISSIONS] }
    return p
  })

/** Local sign-ins that were refused. Anyone can cause one, so past a burst they are counted. */
export class LocalRefusals {
  private readonly sampler = new Sampler(60_000, 20)

  log(reason: string): Effect.Effect<void> {
    return Effect.suspend(() => {
      const now = Date.now()
      if (!this.sampler.allow(now)) return Effect.void
      return Effect.logWarning("Local sign-in was refused.").pipe(
        Effect.annotateLogs({ event: "auth.local-login-refused", reason, held_back: this.sampler.flush(now) })
      )
    })
  }

  /** Says how many were counted rather than logged: for shutdown. */
  logHeldBack(): Effect.Effect<void> {
    return Effect.suspend(() => {
      const held = this.sampler.drain(Date.now())
      if (held === 0) return Effect.void
      return Effect.logWarning("Refused local sign-ins were counted rather than logged.").pipe(
        Effect.annotateLogs({ event: "auth.local-login-refused-summary", held_back: held })
      )
    })
  }
}

/**
 * GET and POST /app/login/once. GET only shows the page, so a link preview or prefetch cannot use a
 * link up.
 */
export const localOnce = (a: Access, r: AuthRequest): Effect.Effect<Response> =>
  Effect.gen(function* () {
    if (r.method !== "GET" && r.method !== "POST") return deny(405)
    const pages = a.opts.pages
    if (!localRequest(r)) {
      yield* a.localRefusals.log("not-loopback")
      return noStore(a.loginHelp(r, 403))
    }
    if (r.method === "GET") {
      if (pages === undefined) return deny(404)
      return noStore(pages.loginOnce(r))
    }
    const expired = Effect.gen(function* () {
      yield* a.localRefusals.log("expired")
      return pages === undefined ? deny(410) : noStore(pages.loginExpired(r, 410))
    })
    // Not counted: any web page can post here, and must not use up the person's own tries.
    if (!localFormOK(r)) return yield* expired
    if (a.localFails.blocked(Date.now())) {
      yield* a.localRefusals.log("rate-limited")
      const resp = pages === undefined ? deny(429) : noStore(pages.loginTooMany(r))
      resp.headers.set("Retry-After", "60")
      return resp
    }
    const failedGuess = Effect.suspend(() => {
      a.localFails.fail()
      return expired
    })
    const token = yield* readLocalToken(r)
    if (token === undefined) return yield* failedGuess
    const spent = yield* Effect.result(consumeLocalLink(a.opts.store.sql, token))
    if (spent._tag === "Failure") {
      // Not known to be spent or expired, so it isn't called that, or counted as a bad try.
      yield* Effect.logError("Could not read a local sign-in link.").pipe(
        Effect.annotateLogs({ event: "auth.local-link-failed", error: spent.failure.message })
      )
      const resp = pages === undefined ? deny(503) : noStore(pages.loginBusy(r))
      resp.headers.set("Retry-After", "5")
      return resp
    }
    if (!spent.success) return yield* failedGuess
    const created = yield* Effect.result(createLocalSession(a.opts.store))
    if (created._tag === "Failure") {
      yield* Effect.logError("Could not create a local session.").pipe(
        Effect.annotateLogs({ event: "auth.local-session-failed", error: created.failure.message })
      )
      return deny(503)
    }
    yield* Effect.logInfo("Local sign-in link used.").pipe(
      Effect.annotateLogs({
        event: "audit.local-login-redeemed",
        link_id: localLinkId(token),
        session_id: created.success.id,
        actor_kind: "local"
      })
    )
    return redirect("/app", localSessionCookie(created.success.token))
  })

/**
 * Handles what a local session or local sign-in owns among the browser paths: the answer, or
 * undefined when it is not one of them.
 */
export const localUIAccess = (a: Access, r: AuthRequest): Effect.Effect<Response | undefined> =>
  Effect.gen(function* () {
    const p = pathOf(r.url)
    if (p === LOCAL_ONCE_PATH) return yield* localOnce(a, r)
    if (p === "/app/login" && !(a.opts.browser?.enabled() ?? false) && r.method === "GET" && localNavigation(r)) {
      return a.loginHelp(r, 403)
    }
    if (p === "/app/logout") {
      const token = localCookieToken(r)
      if (token === "" || !localRequest(r)) return undefined
      if (r.method !== "POST" || !localSameOrigin(r)) return deny(403)
      const deleted = yield* Effect.result(deleteLocalSession(a.opts.store.sql, token))
      if (deleted._tag === "Failure") {
        yield* Effect.logError("Could not end a local session; it stays valid until it expires.").pipe(
          Effect.annotateLogs({ event: "local-session.delete-failed", error: deleted.failure.message })
        )
        // The session is still good, so the person isn't told otherwise and keeps the cookie.
        return deny(503, { "Retry-After": "5" })
      }
      return new Response(null, {
        status: 204,
        headers: { "Set-Cookie": formatCookie(clearLocalSessionCookie()) }
      })
    }
    if (p !== "/app/session" && !p.startsWith("/app/api/")) return undefined
    const principal = yield* localPrincipal(a, r)
    if (principal === undefined) return undefined
    const session = p === "/app/session"
    if (session && r.method !== "GET") return deny(405)
    const target = p.slice("/app/api".length)
    if (!localSameOrigin(r) && !(isRunEvents(target) && localSameOriginStream(r))) return deny(403)
    if (!session && !a.opts.allowed(r.method, target)) return deny(404)
    yield* setAuth(principal)
    if (session) {
      return mapResponse(
        200,
        { authenticated: true, permissions: principal.permissions, localSession: true },
        { "Cache-Control": "no-store" }
      )
    }
    return yield* a.forwardAsBrowser(r, principal, target)
  })

const badPayload = () => ApiError.validationFailed("Invalid local session payload.")

/**
 * The local sessions API: GET lists them (sessions:read), POST revokes one or all
 * (sessions:revoke). Bodies never carry a token.
 */
export const localSessionsAPI = (a: Access, r: AuthRequest): Effect.Effect<Response> =>
  Effect.gen(function* () {
    const p = yield* a.opts.caller(r)
    if (p === undefined || !authenticated(p)) return ApiError.toWebResponse(yield* ApiError.unauthorizedHere)
    const answer = (e: ApiError.ApiError) => noStore(ApiError.toWebResponse(e))
    switch (r.method) {
      case "GET": {
        if (!can(p, "sessions:read")) return answer(yield* ApiError.forbiddenHere)
        const list = yield* Effect.result(listLocalSessions(a.opts.store.sql))
        if (list._tag === "Failure") return answer(ApiError.serviceUnavailable("Local sessions"))
        return ApiError.jsonResponse(200, { sessions: list.success }, { "Cache-Control": "no-store" })
      }
      case "POST": {
        if (!can(p, "sessions:revoke")) return answer(yield* ApiError.forbiddenHere)
        const body = yield* readBody(r, 1024)
        if (body === undefined || body.length > 1024) return answer(badPayload())
        const asked = readRevocation(utf8Text(body))
        if (asked === undefined) return answer(badPayload())
        const { action, id } = asked
        let revoked: Effect.Effect<number, { readonly message: string }>
        if (action === "revoke-all" && id === "") revoked = revokeAllLocal(a.opts.store.sql)
        else if (action === "revoke" && id !== "") {
          revoked = Effect.map(revokeLocalSession(a.opts.store.sql, id), (found) => (found ? 1 : 0))
        } else return answer(badPayload())
        const n = yield* Effect.result(revoked)
        if (n._tag === "Failure") return answer(ApiError.serviceUnavailable("Local sessions"))
        const e = localSessionsRevokedEvent({ kind: p.kind, id: p.id }, id, n.success)
        yield* Effect.logInfo(e.message).pipe(Effect.annotateLogs(Object.fromEntries(e.attrs)))
        return ApiError.jsonResponse(200, { revoked: n.success }, { "Cache-Control": "no-store" })
      }
    }
    // Checked here, not by the route table's gate: the caller is authenticated first, and the 405 carries Cache-Control.
    return answer(ApiError.methodNotAllowed("GET, POST"))
  })
