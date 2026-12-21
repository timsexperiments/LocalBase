// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/gateway/browser's tests: local_test.go (through Access alone, with what they read inside
 * it), harness_test.go, admission_query_test.go, unload_query_test.go, usage_query_test.go and
 * run_events_test.go; and what Access answers itself on the paths those tests do not reach.
 */
import { afterAll, describe, expect, test } from "bun:test"
import { Effect, Logger } from "effect"
import { PERMISSIONS, type Principal } from "../../../src/auth/auth.ts"
import { issueLocalLink, LOCAL_COOKIE, LOCAL_ONCE_PATH, localRequest } from "../../../src/auth/local.ts"
import { markLookupFailed, withLookupState } from "../../../src/auth/lookup.ts"
import { randomToken } from "../../../src/auth/users.ts"
import { type AuthRequest, encodeQuery, responseCookies } from "../../../src/auth/web.ts"
import { Access, forwardedQuery, isRunEvents, isUIAccessPath } from "../../../src/gateway/browser/browser.ts"
import {
  LOCAL_REDEEM_FAILURES,
  localPrincipal,
  localSessionsAPI,
  type LoginPages
} from "../../../src/gateway/browser/local.ts"
import { pathOf } from "../../../src/gateway/browser/paths.ts"
import { fromWeb } from "../../../src/gateway/browser/request.ts"
import { BrowserPrincipal } from "../../../src/gateway/httpx/principal.ts"
import type { Store } from "../../../src/store/handle.ts"
import { run } from "../../store/helpers.ts"
import { setup, testStore } from "../../auth/helpers.ts"

setup()

/** gatewaytest.Pages: local sign-in's pages as a word each, for tests to tell them apart. */
const word = (status: number, body: string) => new Response(body, { status })
const pages: LoginPages = {
  loginHelp: (r, status) => word(status, localRequest(r) ? "help local" : "help remote"),
  loginUnavailable: (_r, status) => word(status, "unavailable"),
  loginWrongAddress: () => word(403, "wrong address"),
  loginBusy: () => word(503, "busy page"),
  loginOnce: () => word(200, "redeem page"),
  loginExpired: (_r, status) => word(status, "expired page"),
  loginTooMany: () => word(429, "too many page")
}

interface Harness {
  readonly base: string
  readonly access: Access
  readonly store: Store
  /** What the API behind Access saw: the principal it ran as. */
  readonly seen: Array<Principal | undefined>
}

const servers: Array<{ stop: (force?: boolean) => void }> = []
afterAll(() => {
  for (const s of servers.splice(0)) s.stop(true)
})

/**
 * newAccessHarness: an Access served over a real socket, which is what the loopback rule reads, with
 * local sign-in's pages, no browser sign-in and a scratch store. The API behind it answers 200 to what
 * it is allowed (GET /_localbase/models), with its path and the names of the headers it got.
 */
const harness = async (options: { readonly noAuth?: boolean; readonly caller?: Principal } = {}): Promise<Harness> => {
  const store = await testStore()
  const seen: Array<Principal | undefined> = []
  const access = new Access({
    handler: (r: AuthRequest) =>
      Effect.map(BrowserPrincipal, (p) => {
        seen.push(p)
        const names = r.headers instanceof Headers ? [...r.headers.keys()] : Object.keys(r.headers)
        return Response.json({ path: pathOf(r.url), url: r.url, headers: names })
      }),
    store,
    pages,
    noAuth: options.noAuth,
    rootDir: "/nonexistent",
    allowed: (method, path) => method === "GET" && path === "/_localbase/models",
    caller: () => Effect.succeed(options.caller),
    lookupFailed: () => markLookupFailed
  })
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req, srv) => {
      const r = fromWeb(req, srv.requestIP(req), { address: "127.0.0.1", port: srv.port ?? 0 })
      const p = pathOf(r.url)
      const handler = p === "/_localbase/sessions/local" ? localSessionsAPI(access, r) : access.uiAccess(r)
      return Effect.runPromise(withLookupState(handler).pipe(Effect.provide(Logger.layer([]))))
    }
  })
  servers.push(server)
  return { base: `http://127.0.0.1:${server.port}`, access, store, seen }
}

/** LocalClient.Send: a request with the headers in set (Host sets the request's host), not following redirects. */
const send = async (
  h: Harness,
  method: string,
  path: string,
  body: string,
  set: Readonly<Record<string, string>>
): Promise<{ readonly resp: Response; readonly body: string }> => {
  const resp = await fetch(h.base + path, {
    method,
    headers: set,
    redirect: "manual",
    ...(method === "GET" || method === "HEAD" ? {} : { body })
  })
  return { resp, body: await resp.text() }
}

/** LocalClient.Redeem: posts a local sign-in link's token as the sign-in page does, with any extra headers. */
const redeem = (h: Harness, token: string, extra: Readonly<Record<string, string>> = {}) =>
  send(h, "POST", LOCAL_ONCE_PATH, encodeQuery(new Map([["token", [token]]])), {
    Origin: h.base,
    "Sec-Fetch-Site": "same-origin",
    "Content-Type": "application/x-www-form-urlencoded",
    ...extra
  })

/** SessionCookie: signs in with a new local link and returns the session cookie, checking how it is set. */
const sessionCookie = async (h: Harness): Promise<string> => {
  const token = await run(issueLocalLink(h.store.sql))
  const { resp, body } = await redeem(h, token)
  expect([resp.status, resp.headers.get("Location"), body]).toEqual([303, "/app", ""])
  const c = responseCookies(resp).find((c) => c.name === LOCAL_COOKIE)
  if (c === undefined) throw new Error("no session cookie")
  expect(c.raw).toContain("HttpOnly")
  expect(c.raw).toContain("SameSite=Strict")
  expect(c.raw).toContain("Path=/")
  expect(c.raw).not.toContain("Secure")
  expect(c.raw).not.toContain("Domain")
  return `${c.name}=${c.value}`
}

/** LocalUI: the headers the UI sends with a local session's cookie, from origin. */
const localUI = (cookie: string, origin: string): Record<string, string> => ({
  Cookie: cookie,
  "X-Localbase-Ui": "1",
  Origin: origin,
  "Sec-Fetch-Site": "same-origin"
})

describe("local sessions through Access", () => {
  // Proxied requests can neither redeem a link nor use a valid session.
  test("the loopback rule", async () => {
    const h = await harness()
    const ck = await sessionCookie(h)
    const session = await send(h, "GET", "/app/session", "", localUI(ck, h.base))
    expect(session.resp.status).toBe(200)
    expect(session.body).toContain(`"localSession":true`)
    expect(session.body).toContain(`"system:manage"`)
    const markers: ReadonlyArray<Record<string, string>> = [
      { "X-Forwarded-For": "203.0.113.9" },
      { Forwarded: "for=203.0.113.9" },
      { "X-Forwarded-Host": "localbase.example.com" },
      { "X-Forwarded-Proto": "https" },
      { "X-Real-Ip": "203.0.113.9" },
      { "Cf-Connecting-Ip": "203.0.113.9" },
      { "Cf-Ray": "abc" },
      { "Cf-Access-Jwt-Assertion": "x" },
      { Host: "localbase.example.com" },
      { Host: "attacker.example:80" },
      { Host: "127.0.0.1:1" }
    ]
    for (const m of markers) {
      const label = Object.entries(m)[0]?.join("=")
      const token = await run(issueLocalLink(h.store.sql))
      const r = await redeem(h, token, m)
      expect({ label, status: r.resp.status, cookies: r.resp.headers.getSetCookie().length }).toEqual({
        label,
        status: 403,
        cookies: 0
      })
      const withMarker = { ...localUI(ck, h.base), ...m }
      expect({ label, status: (await send(h, "GET", "/app/session", "", withMarker)).resp.status }).not.toEqual({
        label,
        status: 200
      })
      expect({
        label,
        status: (await send(h, "GET", "/app/api/_localbase/models", "", withMarker)).resp.status
      }).not.toEqual({
        label,
        status: 200
      })
      // MustLocalRequest: a request made but not sent has no peer, so it is never local.
      const unsent: AuthRequest = {
        method: "GET",
        url: "/app",
        host: m["Host"] ?? h.base.slice("http://".length),
        headers: new Headers({ Cookie: ck, ...m })
      }
      expect(await run(withLookupState(localPrincipal(h.access, unsent)))).toBeUndefined()
    }
    // The refusals left the session usable from the machine itself.
    expect((await send(h, "GET", "/app/session", "", localUI(ck, h.base))).resp.status).toBe(200)
  })

  test("login links are rate limited", async () => {
    const h = await harness()
    for (let i = 0; i < LOCAL_REDEEM_FAILURES; i++) {
      expect((await redeem(h, randomToken(32))).resp.status).toBe(410)
    }
    const token = await run(issueLocalLink(h.store.sql))
    const limited = await redeem(h, token)
    expect(limited.resp.status).toBe(429)
    expect(limited.resp.headers.get("Retry-After")).not.toBe("")
    expect(limited.body).toBe("too many page")
    // A proxied visitor cannot use up the local person's tries, and the window ends.
    h.access.localFails.start = Date.now() - 60_000
    for (let i = 0; i < LOCAL_REDEEM_FAILURES + 2; i++) {
      await redeem(h, randomToken(32), { "X-Forwarded-For": "203.0.113.9" })
    }
    expect((await redeem(h, token)).resp.status).toBe(303)
  })

  // What the browser's request carries to be let in stays behind: the API sees the browser's identity,
  // not its cookie, its UI marker or any credential sent along with them.
  test("Access forwards no credentials", async () => {
    const h = await harness()
    const ck = await sessionCookie(h)
    const headers = {
      ...localUI(ck, h.base),
      Authorization: "Bearer lb-not-a-key",
      "X-Api-Key": "lb-not-a-key",
      "Accept-Language": "en"
    }
    const r = await send(h, "GET", "/app/api/_localbase/models", "", headers)
    expect(r.resp.status).toBe(200)
    const got = JSON.parse(r.body) as { path: string; headers: Array<string> }
    expect(got.path).toBe("/_localbase/models")
    for (const name of got.headers) {
      const low = name.toLowerCase()
      expect(
        low === "cookie" ||
          low === "authorization" ||
          low === "x-api-key" ||
          low === "x-localbase-ui" ||
          low.startsWith("cf-access-")
      ).toBe(false)
    }
    // Not everything is dropped: a header that isn't a credential goes on.
    expect(got.headers).toContain("accept-language")
    // The API ran as the local session.
    expect(h.seen.at(-1)?.kind).toBe("browser-session")
    expect(h.seen.at(-1)?.id).toBe("local")
  })

  test("what a local session may reach, and signing out", async () => {
    const h = await harness()
    const ck = await sessionCookie(h)
    // Not allowed through /app/api: 404.
    expect((await send(h, "GET", "/app/api/_localbase/keys", "", localUI(ck, h.base))).resp.status).toBe(404)
    // Without the UI marker: another origin's request.
    expect((await send(h, "GET", "/app/api/_localbase/models", "", { Cookie: ck })).resp.status).toBe(403)
    // A run's event stream cannot add the marker, and needs none.
    expect((await send(h, "GET", "/app/api/_localbase/runs/r1/events", "", { Cookie: ck })).resp.status).toBe(404)
    expect((await send(h, "POST", "/app/session", "", localUI(ck, h.base))).resp.status).toBe(405)
    // Signing out needs a POST from the UI.
    expect((await send(h, "GET", "/app/logout", "", localUI(ck, h.base))).resp.status).toBe(403)
    const out = await send(h, "POST", "/app/logout", "", localUI(ck, h.base))
    expect(out.resp.status).toBe(204)
    expect(responseCookies(out.resp).find((c) => c.name === LOCAL_COOKIE)?.maxAge).toBe(0)
    // The session is gone; with no browser sign-in the session probe is a 401.
    expect((await send(h, "GET", "/app/session", "", localUI(ck, h.base))).resp.status).toBe(401)
  })

  test("the redeem page and refusals", async () => {
    const h = await harness()
    const page = await send(h, "GET", LOCAL_ONCE_PATH, "", {})
    expect([page.resp.status, page.body, page.resp.headers.get("Cache-Control")]).toEqual([
      200,
      "redeem page",
      "no-store"
    ])
    expect((await send(h, "PUT", LOCAL_ONCE_PATH, "", {})).resp.status).toBe(405)
    const remote = await send(h, "GET", LOCAL_ONCE_PATH, "", { "X-Forwarded-For": "203.0.113.9", Accept: "text/html" })
    expect([remote.resp.status, remote.body]).toEqual([403, "help remote"])
    // A form post from elsewhere is an expired link, and counts as a bad try.
    const token = await run(issueLocalLink(h.store.sql))
    const elsewhere = await redeem(h, token, { Origin: "http://attacker.example" })
    expect([elsewhere.resp.status, elsewhere.body]).toEqual([410, "expired page"])
    expect(h.access.localFails.count).toBe(1)
  })
})

describe("without browser sign-in", () => {
  test("pages people open get help; the API paths a plain refusal", async () => {
    const h = await harness()
    const login = await send(h, "GET", "/app/login", "", { Accept: "text/html" })
    expect([login.resp.status, login.body]).toEqual([403, "help local"])
    expect((await send(h, "GET", "/app/login", "", {})).resp.status).toBe(401)
    const session = await send(h, "GET", "/app/session", "", {})
    expect(session.resp.status).toBe(401)
    expect(session.body).toContain(`"code":"ui_access_denied"`)
    expect((await send(h, "GET", "/app/api/_localbase/models", "", { Accept: "text/html" })).resp.status).toBe(401)
    expect((await send(h, "GET", "/github/callback", "", { Accept: "text/html" })).body).toBe("help local")
  })

  test("--no-auth: the UI acts with every permission", async () => {
    const h = await harness({ noAuth: true })
    const session = await send(h, "GET", "/app/session", "", {})
    expect(JSON.parse(session.body)).toEqual({ authenticated: true, permissions: [...PERMISSIONS] })
    const api = await send(h, "GET", "/app/api/_localbase/models?x=1", "", { Cookie: "a=b" })
    expect(api.resp.status).toBe(200)
    expect(JSON.parse(api.body).url).toBe("/_localbase/models")
    expect(h.seen.at(-1)?.id).toBe("no-auth")
    expect((await send(h, "GET", "/app/api/_localbase/keys", "", {})).resp.status).toBe(404)
  })
})

describe("the local sessions API", () => {
  const admin: Principal = { kind: "api-key", id: "k1", name: "", permissions: ["sessions:read", "sessions:revoke"] }

  test("lists and revokes, never stored", async () => {
    const h = await harness({ caller: admin })
    await sessionCookie(h)
    await sessionCookie(h)
    const list = await send(h, "GET", "/_localbase/sessions/local", "", {})
    expect(list.resp.status).toBe(200)
    expect(list.resp.headers.get("Cache-Control")).toBe("no-store")
    const sessions = (JSON.parse(list.body) as { sessions: Array<{ id: string }> }).sessions
    expect(sessions.length).toBe(2)
    expect(list.body).not.toContain("token")
    const one = await send(
      h,
      "POST",
      "/_localbase/sessions/local",
      JSON.stringify({ action: "revoke", id: sessions[0]?.id }),
      {}
    )
    expect([one.resp.status, one.body]).toEqual([200, `{"revoked":1}\n`])
    const again = await send(
      h,
      "POST",
      "/_localbase/sessions/local",
      JSON.stringify({ Action: "revoke", ID: sessions[0]?.id }),
      {}
    )
    expect(again.body).toBe(`{"revoked":0}\n`)
    const all = await send(h, "POST", "/_localbase/sessions/local", `{"action":"revoke-all","other":1}`, {})
    expect(all.body).toBe(`{"revoked":1}\n`)
    for (const bad of [
      `{"action":"revoke"}`,
      `{"action":"revoke-all","id":"x"}`,
      `{"action":1}`,
      `{`,
      // json.Unmarshal refuses a byte order mark.
      `\ufeff{"action":"revoke-all"}`,
      "x".repeat(1025)
    ]) {
      const r = await send(h, "POST", "/_localbase/sessions/local", bad, {})
      expect([r.resp.status, r.resp.headers.get("Cache-Control")]).toEqual([400, "no-store"])
      expect(r.body).toContain("Invalid local session payload.")
    }
    const put = await send(h, "PUT", "/_localbase/sessions/local", "", {})
    expect([put.resp.status, put.resp.headers.get("Allow"), put.resp.headers.get("Cache-Control")]).toEqual([
      405,
      "GET, POST",
      "no-store"
    ])
  })

  test("needs a caller with the permission", async () => {
    const anonymous = await harness()
    const r = await send(anonymous, "GET", "/_localbase/sessions/local", "", {})
    expect([r.resp.status, r.resp.headers.get("WWW-Authenticate"), r.resp.headers.get("Cache-Control")]).toEqual([
      401,
      "Bearer",
      null
    ])
    const reader = await harness({ caller: { ...admin, permissions: ["sessions:read"] } })
    expect((await send(reader, "GET", "/_localbase/sessions/local", "", {})).resp.status).toBe(200)
    const forbidden = await send(reader, "POST", "/_localbase/sessions/local", `{"action":"revoke-all"}`, {})
    expect([forbidden.resp.status, forbidden.resp.headers.get("Cache-Control")]).toEqual([403, "no-store"])
  })
})

describe("paths and queries", () => {
  // What the browser sends the admission preview keeps only assumeInstalled.
  test("admission preview: assumeInstalled through the UI", () => {
    expect(forwardedQuery("/_localbase/models/x/admission", "assumeInstalled=1&other=2")).toBe("assumeInstalled=1")
  })

  // What the browser sends unload keeps only `wait`, and nothing else on the way.
  test("unload forwards only wait", () => {
    expect(forwardedQuery("/_localbase/models/m/unload", "wait=false&x=1")).toBe("wait=false")
    expect(forwardedQuery("/_localbase/models/m", "wait=false&x=1")).toBe("")
  })

  // What the browser sends usage keeps its query, and nothing else.
  test("usage forwards its query", () => {
    const got = forwardedQuery("/_localbase/usage", "range=7d&scope=all&group=model&group=route&secret=x")
    for (const want of ["range=7d", "scope=all", "group=model", "group=route"]) expect(got).toContain(want)
    expect(got).not.toContain("secret")
  })

  test("a run's events keep after", () => {
    expect(forwardedQuery("/_localbase/runs/r1/events", "after=5&x=1")).toBe("after=5")
    expect(forwardedQuery("/_localbase/runs/r1/events", "after=")).toBe("")
  })

  // A run's event stream is a run's id then /events, and a create path named alike isn't one.
  test("isRunEvents", () => {
    expect(isRunEvents("/_localbase/runs/v1/chat/completions")).toBe(false)
    expect(isRunEvents("/_localbase/runs/x/events")).toBe(true)
    expect(isRunEvents("/_localbase/runs//events")).toBe(false)
    expect(isRunEvents("/_localbase/runs/x/events/more")).toBe(false)
  })

  test("the browser-owned paths", () => {
    for (const p of [
      "/app/login",
      "/app/login/once",
      "/oidc/callback",
      "/github/callback",
      "/magic-link/callback",
      "/app/login/magic",
      "/app/logout",
      "/app/session",
      "/app/api",
      "/app/api/x"
    ]) {
      expect(isUIAccessPath(p)).toBe(true)
    }
    for (const p of ["/app", "/app/apix", "/v1/models", "/app/session/x"]) expect(isUIAccessPath(p)).toBe(false)
  })

  test("paths are unescaped as Go's URL.Path is", () => {
    expect(pathOf("/app/api/_localbase/models/a%2Fb%20c?x=1")).toBe("/app/api/_localbase/models/a/b c")
    expect(pathOf("/a%zz")).toBe("/a%zz")
  })
})
