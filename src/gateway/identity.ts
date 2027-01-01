// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Who a request is from, and the route guard that asks. */
import { Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import {
  ANONYMOUS,
  authenticated,
  can,
  canonical,
  isBrowser,
  ownerId,
  PERMISSIONS,
  type Principal
} from "../auth/auth.ts"
import { activeKey } from "../auth/guard.ts"
import { localRequest } from "../auth/local.ts"
import { markLookupFailed } from "../auth/lookup.ts"
import { errorText } from "../shared/errors.ts"
import { apiKeyById } from "../store/keys.ts"
import { logAt, type Route } from "./audit.ts"
import type { Config } from "./config.ts"
import { authRequestOf, CurrentExchange, headersOf } from "./exchange.ts"
import * as ApiError from "./httpx/errors.ts"
import { instanceTokenMatches } from "./httpx/instance.ts"
import { Sampler } from "../obs/sampler.ts"
import { BrowserPrincipal, CurrentPrincipal } from "./httpx/principal.ts"
import { CurrentRecorder, setAuth } from "./httpx/recorder.ts"

type Request = HttpServerRequest.HttpServerRequest

/** Refusals that answer 503 when a credential could not be looked up. */
export const unauthorizedAnswer = Effect.map(ApiError.unauthorizedHere, ApiError.toResponse)
export const forbiddenAnswer = Effect.map(ApiError.forbiddenHere, ApiError.toResponse)

export class Identity {
  /** Every request with a credential fails its lookup while the database does. */
  private readonly lookupLog = new Sampler(60_000, 20)

  constructor(private readonly cfg: Config) {}

  /** A failed look at a key or session says nothing about it, so the request is marked and answers 503. */
  lookupFailed(err: unknown): Effect.Effect<void> {
    const now = Date.now()
    if (!this.lookupLog.allow(now)) return markLookupFailed
    const held_back = this.lookupLog.flush(now)
    const annotations = { event: "auth.lookup-failed", error: errorText(err), held_back }
    return logAt("error", "Credential lookup failed.", annotations).pipe(Effect.andThen(markLookupFailed))
  }

  readonly resolveCredential: Effect.Effect<Principal, never, Request> = Effect.gen({ self: this }, function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const r = yield* Effect.result(this.cfg.resolver.resolveAPI(headersOf(req)))
    let p: Principal = ANONYMOUS
    if (r._tag === "Failure") yield* this.lookupFailed(r.failure)
    else p = r.success
    yield* setAuth(p)
    return p
  }).pipe(Effect.withSpan("auth.authenticate"))

  /** A forwarded browser identity, --no-auth, or an API credential. */
  readonly principal: Effect.Effect<Principal, never, Request> = Effect.gen({ self: this }, function* () {
    const bp = yield* BrowserPrincipal
    if (bp !== undefined) return bp
    if (this.cfg.noAuth) return { kind: "environment", id: "", name: "", permissions: [...PERMISSIONS] }
    return yield* this.resolveCredential
  })

  /** This machine's CLI, holding the token from the root's lock file, on a request that passes the loopback rule. */
  readonly localCLI: Effect.Effect<boolean, never, Request> = Effect.gen({ self: this }, function* () {
    const root = this.cfg.root
    if (root === undefined) return false
    const req = yield* HttpServerRequest.HttpServerRequest
    const ex = yield* CurrentExchange
    const headers = headersOf(req)
    if (isBrowser(headers) || !localRequest(authRequestOf(req, ex))) return false
    return instanceTokenMatches(root.instance, headers)
  })

  /** Who made a request, for the audit: the principal the handler resolved, or the local CLI. */
  readonly auditActor: Effect.Effect<{ readonly kind: string; readonly id: string }, never, Request> = Effect.gen(
    { self: this },
    function* () {
      let p = yield* BrowserPrincipal
      if (p === undefined) p = (yield* CurrentRecorder)?.auth
      if (p === undefined && this.cfg.noAuth) p = { kind: "environment", id: "", name: "", permissions: [] }
      if (p !== undefined && p.kind !== "anonymous") return { kind: p.kind, id: p.id }
      if (yield* this.localCLI) return { kind: "cli", id: "" }
      if (p !== undefined) return { kind: p.kind, id: p.id }
      return { kind: "", id: "" }
    }
  )

  /** Whose runs a request may see. */
  readonly runOwner: Effect.Effect<string, never, Request> = Effect.gen({ self: this }, function* () {
    if (this.cfg.noAuth) return "local"
    return ownerId((yield* CurrentPrincipal) ?? ANONYMOUS)
  })

  /** Whether the principal the guard let in holds permission; everyone does without authentication. */
  holds(permission: string): Effect.Effect<boolean> {
    if (this.cfg.noAuth) return Effect.succeed(true)
    return Effect.map(CurrentPrincipal, (p) => can(p ?? ANONYMOUS, permission))
  }

  /**
   * Whether somebody let in a while ago still holds permissions: their key, role or account may be gone since.
   * Fails when that can't be looked up, which says nothing about them.
   */
  still(p: Principal | undefined, permissions: ReadonlyArray<string>): Effect.Effect<boolean, unknown> {
    const { noAuth, browser, store } = this.cfg
    if (noAuth) return Effect.succeed(true)
    const all = (held: ReadonlyArray<string>) => permissions.every((x) => held.includes(x))
    if (p?.kind === "api-key")
      return apiKeyById(store.sql, p.id).pipe(
        Effect.map((key) => activeKey(key) && all(canonical(key.scopes))),
        Effect.catchTag("KeyNotFoundError", () => Effect.succeed(false))
      )
    if (p?.identity !== undefined && browser?.enabled() === true)
      return Effect.map(browser.authorizeChecked(p.identity), (d) => all(d.permissions))
    return Effect.succeed(all(p?.permissions ?? []))
  }

  /**
   * Runs next only for a caller with permission ("signed-in": any authenticated one). A browser
   * identity forwarded through /app/api arrives already resolved.
   */
  guard(permission: string, next: Route): Route {
    const self = this
    const lacks = (p: Principal) => permission !== "signed-in" && !can(p, permission)
    return Effect.gen(function* () {
      if (self.cfg.noAuth) return yield* next
      let p = yield* BrowserPrincipal
      if (p !== undefined) yield* setAuth(p)
      else {
        p = yield* self.resolveCredential
        if (!authenticated(p)) return yield* unauthorizedAnswer
      }
      if (lacks(p)) return yield* forbiddenAnswer
      return yield* Effect.provideService(next, CurrentPrincipal, p)
    })
  }

  /** A path no route has: 401 to a caller without a credential, else route_disabled. */
  readonly unmatched: Effect.Effect<HttpServerResponse.HttpServerResponse, never, Request> = Effect.gen(
    { self: this },
    function* () {
      if (!this.cfg.noAuth) {
        const p = yield* this.resolveCredential
        if (!authenticated(p)) return yield* unauthorizedAnswer
      }
      return ApiError.toResponse(ApiError.routeDisabled())
    }
  )
}
