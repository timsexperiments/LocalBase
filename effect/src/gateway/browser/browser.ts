// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Browser access routes (internal/gateway/browser/browser.go, ui/access.ts): sign-in, sign-out, the
 * session probe, and /app/api/* forwarding, which lets the UI's own fetches (chat streaming, media,
 * admin) reach the API as the signed-in browser identity.
 *
 * Requests are the auth unit's {@link AuthRequest} and answers web `Response`s, as the auth handlers
 * these call take and give them.
 */
import { Effect } from "effect"
import { PERMISSIONS, type Principal } from "../../auth/auth.ts"
import type { Browser } from "../../auth/browser.ts"
import { MAGIC_CALLBACK_PATH, MAGIC_REQUEST_PATH, OIDC_CALLBACK_PATH } from "../../auth/browser.ts"
import type { Identity } from "../../auth/decision.ts"
import { loadEmail, sendEmail } from "../../auth/email.ts"
import { markLookupFailed } from "../../auth/lookup.ts"
import { deny } from "../../auth/respond.ts"
import type { AuthRequest } from "../../auth/web.ts"
import type { Store } from "../../store/handle.ts"
import { lookupFailure, toWebResponse } from "../httpx/errors.ts"
import { BrowserPrincipal } from "../httpx/principal.ts"
import { markAuthenticated, setAuth } from "../httpx/recorder.ts"
import { escapePath, forwardedQuery, isRunEvents, pathOf, rawQueryOf } from "./paths.ts"
import { localNavigation, localPrincipal, localUIAccess, LocalLimit, type LoginPages, mapResponse } from "./local.ts"

export { forwardedQuery, isRunEvents, isUIAccessPath, pathOf } from "./paths.ts"

/** What Access needs from the gateway. */
export interface Options {
  /** The gateway's routes: a browser's request goes on to them as the browser's identity. */
  readonly handler: (r: AuthRequest) => Effect.Effect<Response>
  readonly store: Store
  /** Browser sign-in; undefined (or disabled) when it isn't configured. */
  readonly browser?: Browser | undefined
  /** --no-auth (loopback development), where the UI acts with every permission. */
  readonly noAuth?: boolean | undefined
  /** Renders local sign-in's pages (DESIGN §28); undefined in tests without a UI. */
  readonly pages?: LoginPages | undefined
  /** Holds the email settings a magic link is sent with. */
  readonly rootDir: string
  /** What the browser may call through /app/api. */
  readonly allowed: (method: string, path: string) => boolean
  /** Who a request to the local sessions API is from. */
  readonly caller: (r: AuthRequest) => Effect.Effect<Principal | undefined>
  /** Logs a failed look at a key or session, and marks the request. */
  readonly lookupFailed: (r: AuthRequest, err: unknown) => Effect.Effect<void>
}

/** Every header of a request, by name. */
const headerEntries = (r: AuthRequest): Array<readonly [string, string]> => {
  const h = r.headers
  if (h instanceof Headers) return [...h.entries()]
  const out: Array<readonly [string, string]> = []
  for (const [k, v] of Object.entries(h)) if (v !== undefined) out.push([k, v])
  return out
}

/** What a browser's request carries to be let in: never forwarded. */
const isCredentialHeader = (name: string): boolean => {
  const low = name.toLowerCase()
  return (
    low.startsWith("cf-access-") ||
    low === "cookie" ||
    low === "authorization" ||
    low === "x-api-key" ||
    low === "x-localbase-ui"
  )
}

/** The request an /app/api call becomes: its target, the query the route reads, and headers without credentials. */
const forwardOf = (r: AuthRequest, target: string, stripCredentials: boolean): AuthRequest => {
  const headers = new Headers()
  for (const [k, v] of headerEntries(r)) if (!stripCredentials || !isCredentialHeader(k)) headers.append(k, v)
  const query = forwardedQuery(target, rawQueryOf(r.url))
  const path = escapePath(target)
  return { ...r, url: query === "" ? path : `${path}?${query}`, headers }
}

/** The browser access layer for one gateway. */
export class Access {
  readonly localFails = new LocalLimit()

  constructor(readonly opts: Options) {}

  /** The signed-in browser identity of a request. */
  principal(
    r: AuthRequest
  ): Effect.Effect<{ readonly principal: Principal; readonly identity: Identity | undefined } | undefined> {
    const self = this
    return Effect.gen(function* () {
      const local = yield* localPrincipal(self, r)
      if (local !== undefined) return { principal: local, identity: undefined }
      const b = self.opts.browser
      if (b === undefined || !b.enabled()) return undefined
      const authn = yield* Effect.result(b.authenticateChecked(r))
      if (authn._tag === "Failure") {
        yield* self.opts.lookupFailed(r, authn.failure)
        return undefined
      }
      const { identity, owner } = authn.success
      if (identity === undefined) return undefined
      const d = yield* Effect.result(b.authorizeChecked(identity))
      if (d._tag === "Failure") {
        yield* markLookupFailed // authorizeChecked has logged it
        return undefined
      }
      yield* markAuthenticated
      const principal: Principal = {
        kind: "browser-session",
        id: owner,
        name: identity.verifiedEmail,
        permissions: d.success.permissions,
        identity
      }
      return { principal, identity }
    })
  }

  /** Runs an API route as the browser identity (forwardAsBrowser), without credentials. */
  forwardAsBrowser(r: AuthRequest, principal: Principal, target: string): Effect.Effect<Response> {
    return Effect.provideService(this.opts.handler(forwardOf(r, target, true)), BrowserPrincipal, principal)
  }

  /** Serves the browser-owned paths (UIAccess). */
  uiAccess(r: AuthRequest): Effect.Effect<Response> {
    const self = this
    return Effect.gen(function* () {
      const p = pathOf(r.url)
      const b = self.opts.browser
      if (self.opts.noAuth === true && (p === "/app/session" || p.startsWith("/app/api/"))) {
        // --no-auth (loopback development): the UI acts with every permission.
        const full: Principal = { kind: "browser-session", id: "no-auth", name: "", permissions: [...PERMISSIONS] }
        if (p === "/app/session") return mapResponse(200, { authenticated: true, permissions: full.permissions })
        const target = p.slice("/app/api".length)
        if (!self.opts.allowed(r.method, target)) return deny(404)
        return yield* Effect.provideService(self.opts.handler(forwardOf(r, target, false)), BrowserPrincipal, full)
      }
      const local = yield* localUIAccess(self, r)
      if (local !== undefined) return local
      const failed = yield* lookupFailure
      if (failed !== undefined) return toWebResponse(failed)
      if (b === undefined || !b.enabled()) {
        // Only the pages people open: the session and API paths stay as they are.
        if (p !== "/app/session" && !p.startsWith("/app/api")) return self.loginHelp(r, 401)
        return deny(401)
      }
      const exact = b.exactHost(r)
      switch (p) {
        case "/app/login":
          if (r.method !== "GET") return deny(405)
          if (!exact) return self.denyPerson(r, 403)
          return yield* b.startLogin(r)
        case OIDC_CALLBACK_PATH:
          if (r.method !== "GET" || !exact || !b.direct()) return self.denyPerson(r, 403)
          return yield* b.completeLogin(r)
        case "/github/callback":
          return self.denyPerson(r, 403) // GitHub OAuth is not offered (DESIGN §11)
        case MAGIC_REQUEST_PATH:
          if (r.method !== "POST" || !exact || !b.direct()) return self.denyPerson(r, 403)
          return yield* b.requestMagicLink(r, (to, link) =>
            Effect.gen(function* () {
              const cfg = yield* loadEmail(self.opts.rootDir)
              if (cfg === undefined) return
              yield* sendEmail(
                cfg,
                to,
                "Sign in to LocalBase",
                "Sign in to LocalBase:\n\n" + link + "\n\nThis link expires in 15 minutes and can be used once."
              )
            })
          )
        case MAGIC_CALLBACK_PATH:
          if (!exact || !b.direct()) return self.denyPerson(r, 403)
          if (r.method === "GET") return b.magicLinkPage()
          if (r.method === "POST") return yield* b.completeMagicLink(r)
          return deny(403)
        case "/app/logout":
          if (r.method !== "POST" || !b.sameOrigin(r)) return self.denyPerson(r, 403)
          return yield* b.logout(r)
      }
      const session = p === "/app/session"
      if (session && r.method !== "GET") return deny(405)
      const target = p.slice("/app/api".length)
      if (!b.sameOrigin(r) && !(isRunEvents(target) && b.sameOriginStream(r))) return deny(403)
      if (!session && !self.opts.allowed(r.method, target)) return deny(404)
      const found = yield* self.principal(r)
      if (found === undefined) {
        const failure = yield* lookupFailure
        return failure !== undefined ? toWebResponse(failure) : deny(401)
      }
      yield* setAuth(found.principal)
      if (session) {
        const body: Record<string, unknown> = { authenticated: true, permissions: found.principal.permissions }
        const email = found.identity?.verifiedEmail ?? ""
        if (email !== "") body["verifiedEmail"] = email
        const logout = b.cloudflareLogout()
        if (logout !== "") body["logoutUrl"] = logout
        return mapResponse(200, body, { "Cache-Control": "no-store" })
      }
      return yield* self.forwardAsBrowser(r, found.principal, target)
    })
  }

  /** Refuses a sign-in route: a person opening a page gets words; anything else gets the usual answer. */
  denyPerson(r: AuthRequest, status: number): Response {
    const b = this.opts.browser
    const pages = this.opts.pages
    if (pages === undefined || !localNavigation(r)) return deny(status)
    if (b === undefined || !b.exactHost(r)) return pages.loginWrongAddress(r, b?.config?.origin ?? "")
    return pages.loginUnavailable(r, status)
  }

  loginHelp(r: AuthRequest, status: number): Response {
    if (this.opts.pages === undefined || !localNavigation(r)) return deny(status)
    return this.opts.pages.loginHelp(r, status)
  }
}
