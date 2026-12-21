// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * credential_lookup_test.go: when a credential can't be looked up, nothing about it is known. A good
 * key is never told it is bad or lacks permission, and a signed-in person is never signed out: the
 * answer is a 503 that says when to come back.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { SESSION_COOKIE } from "../../../src/auth/browser.ts"
import {
  issueLocalLink,
  LOCAL_COOKIE,
  LOCAL_ONCE_PATH,
  localRequest,
  localSessionCookie
} from "../../../src/auth/local.ts"
import { createSession } from "../../../src/auth/users.ts"
import { responseCookies } from "../../../src/auth/web.ts"
import type { LoginPages } from "../../../src/gateway/browser/local.ts"
import { type Gateway, newGateway } from "../gatewaytest.ts"
import {
  directAccess,
  gatewayPatterns,
  isPublicPath,
  isSignInPath,
  MATRIX_METHODS,
  matrixPaths,
  newMatrix,
  TOKEN_ROUTES,
  uiPatterns
} from "./matrix.ts"

const closeStore = (m: { readonly g: { readonly store: { readonly close: Effect.Effect<void, unknown> } } }) =>
  Effect.runPromise(m.g.store.close)

test("a lookup failure is never an answer about the key", async () => {
  const m = await newMatrix()
  const headers = { Authorization: "Bearer " + m.noScopes }
  let sawGuard = false
  let sawPrincipal = false
  // Closing the store makes every key lookup fail, the way a database that won't answer does.
  await closeStore(m)
  const problems: Array<string> = []
  for (const path of matrixPaths(gatewayPatterns()).keys()) {
    if (isPublicPath(path) || isSignInPath(path) || TOKEN_ROUTES.includes(path)) continue
    for (const method of MATRIX_METHODS) {
      if (method === "OPTIONS") continue // answered before any credential is read
      const r = await m.send(method, path, "", headers)
      if (
        r.status === 401 ||
        r.status === 403 ||
        r.body.includes("invalid_api_key") ||
        r.body.includes("insufficient_permissions")
      ) {
        problems.push(`${method} ${path}: ${r.status} ${r.body.slice(0, 200)}`)
      }
      if (path === "/v1/chat/completions" && method === "POST") sawGuard = r.status === 503
      else if (path === "/_localbase/model-management" && method === "POST") sawPrincipal = r.status === 503
      else if (path === "/_localbase/api-keys" && method === "POST" && r.status !== 503) {
        problems.push(`${method} ${path}: ${r.status} ${r.body.slice(0, 200)}, want 503`)
      }
    }
  }
  const r = await m.send("GET", "/v1/no-such-route", "", headers)
  expect(problems).toEqual([])
  expect({ sawGuard, sawPrincipal, sawUnmatched: r.status === 503 }).toEqual({
    sawGuard: true,
    sawPrincipal: true,
    sawUnmatched: true
  })
})

// The same answer carries what a client needs to come back.
test("a lookup failure says when to retry", async () => {
  const m = await newMatrix()
  await closeStore(m)
  for (const target of ["/_localbase/model-management", "/v1/chat/completions", "/_localbase/api-keys"]) {
    const r = await m.raw(
      "POST",
      target,
      "",
      { Authorization: "Bearer " + m.noScopes, "Content-Type": "application/json" },
      "{}"
    )
    expect([target, r.status]).toEqual([target, 503])
    expect(r.headers.get("retry-after") ?? "").not.toBe("")
  }
})

// A key that really isn't one still hears so, with the database working.
test("a key that is not valid is still 401", async () => {
  const m = await newMatrix()
  for (const target of [
    "/_localbase/model-management",
    "/v1/chat/completions",
    "/_localbase/api-keys",
    "/v1/no-such-route"
  ]) {
    const r = await m.send("POST", target, "", { Authorization: "Bearer lb_not_a_key_at_all" })
    expect([target, r.status]).toEqual([target, 401])
  }
  const r = await m.send("POST", "/_localbase/model-management", "", { Authorization: "Bearer " + m.noScopes })
  expect(r.status).toBe(403)
})

// A signed-in person whose session can't be read isn't signed out: not sent to sign in, not told no.
// Every page and browser route, with each kind of session cookie.
describe("a session lookup failure is not signed out", () => {
  const cases = [
    ["a browser session", true, "lb.example", `${SESSION_COOKIE}=${"a".repeat(43)}`],
    ["a local session", false, "", `${localSessionCookie("a".repeat(43)).name}=${"a".repeat(43)}`]
  ] as const
  test.each(cases)("%s", async (_name, direct, host, cookie) => {
    const m = await newMatrix(direct ? directAccess() : undefined)
    await closeStore(m)
    const origin = host === "" ? `http://127.0.0.1:${m.g.listening.port}` : "https://lb.example"
    const headers = {
      Cookie: cookie,
      Origin: origin,
      "Sec-Fetch-Site": "same-origin",
      "X-Localbase-Ui": "1",
      Accept: "text/html"
    }
    const paths = matrixPaths(uiPatterns())
    for (const p of ["/app/session", "/app/api/_localbase/host", "/app/api/_localbase/models"]) paths.set(p, p)
    let saw503 = 0
    const problems: Array<string> = []
    for (const path of paths.keys()) {
      const checked = path === "/app/session" || path.startsWith("/app/api/")
      if (
        !checked &&
        (!path.startsWith("/app/") ||
          path.startsWith("/app/assets/") ||
          path.startsWith("/app/login") ||
          path === "/app/logout")
      ) {
        continue // no session in it, or how one is made
      }
      const r = await m.send("GET", path, host, headers)
      const location = r.headers.get("location") ?? ""
      if (
        r.status === 401 ||
        r.status === 403 ||
        location.includes("/app/login") ||
        r.body.includes(`href="/app/login`)
      ) {
        problems.push(`GET ${path}: ${r.status}, location ${location}, ${r.body.slice(0, 160)}`)
      }
      if (r.status === 503) saw503++
      if (
        r.status === 503 &&
        path.startsWith("/app/chat") &&
        (!r.body.includes("We can’t check your sign-in right now") ||
          !r.body.includes("<title>Can’t check your sign-in · LocalBase</title>"))
      ) {
        problems.push(`GET ${path}: ${r.body.slice(0, 300)}`)
      }
    }
    expect(problems).toEqual([])
    expect(saw503).toBeGreaterThanOrEqual(3)
  })
})

// A page's fragment request gets no redirect either, and says when to come back.
test("a session lookup failure on a fragment", async () => {
  const m = await newMatrix(directAccess())
  await closeStore(m)
  const r = await m.raw(
    "GET",
    "/app/chat",
    "lb.example",
    { Cookie: `${SESSION_COOKIE}=${"a".repeat(43)}`, "HX-Request": "true" },
    ""
  )
  expect(r.status).toBe(503)
  expect(r.headers.get("retry-after") ?? "").not.toBe("")
  expect(r.headers.get("hx-redirect")).toBeUndefined()
})

// With the database working, a session that doesn't exist is sent to sign in, as before.
test("a session that does not exist is still signed out", async () => {
  const m = await newMatrix(directAccess())
  const cookie = `${SESSION_COOKIE}=${"b".repeat(43)}`
  let r = await m.send("GET", "/app/chat", "lb.example", { Cookie: cookie, Accept: "text/html" })
  expect(r.status).toBe(303)
  expect(r.headers.get("location")).toContain("/app/login")
  r = await m.send("GET", "/app/session", "lb.example", {
    Cookie: cookie,
    Origin: "https://lb.example",
    "Sec-Fetch-Site": "same-origin",
    "X-Localbase-Ui": "1"
  })
  expect(r.status).toBe(401)
})

// A session that reads fine and a policy that doesn't: that's not a person with no permissions.
test("a policy lookup failure is not a refusal", async () => {
  const access = directAccess()
  const m = await newMatrix(access)
  const issuer = access.provider.registrations.find((r) => r.kind === "oidc")?.issuer ?? ""
  const token = await Effect.runPromise(
    createSession(m.g.store, "owner", { issuer, subject: "p", verifiedEmail: "person@example.com" })
  )
  await Effect.runPromise(m.g.store.sql`DROP TABLE auth_settings`)
  let r = await m.send("GET", "/app/session", "lb.example", {
    Cookie: `${SESSION_COOKIE}=${token}`,
    Origin: "https://lb.example",
    "Sec-Fetch-Site": "same-origin",
    "X-Localbase-Ui": "1"
  })
  expect(r.status).toBe(503)
  r = await m.send("GET", "/app/chat", "lb.example", { Cookie: `${SESSION_COOKIE}=${token}`, Accept: "text/html" })
  expect(r.status).toBe(503)
})

// Signing out when the session can't be ended: it is still good, so the person isn't told it's gone
// and keeps the cookie.
test("a sign-out that failed does not say signed out", async () => {
  const m = await newMatrix(directAccess())
  await closeStore(m)
  const r = await m.raw(
    "POST",
    "/app/logout",
    "lb.example",
    {
      Cookie: `${SESSION_COOKIE}=${"a".repeat(43)}`,
      Origin: "https://lb.example",
      "Sec-Fetch-Site": "same-origin",
      "X-Localbase-Ui": "1"
    },
    ""
  )
  expect(r.status).toBe(503)
  expect(r.headers.get("retry-after") ?? "").not.toBe("")
  expect(r.headers.get("set-cookie")).toBeUndefined()
})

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

/** newLocalGateway: authentication on, local sign-in with the word pages. */
const newLocalGateway = () => newGateway({ loginPages: pages })

/** LocalClient.Redeem: posts a local sign-in link's token as the sign-in page does. */
const redeem = (g: Gateway, token: string) =>
  g.fetch(LOCAL_ONCE_PATH, {
    method: "POST",
    body: new URLSearchParams({ token }).toString(),
    headers: { Origin: g.url, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/x-www-form-urlencoded" }
  })

/** SessionCookie: signs in with a new local link and returns the session cookie. */
const localCookie = async (g: Gateway): Promise<string> => {
  const token = await Effect.runPromise(issueLocalLink(g.store.sql))
  const resp = await redeem(g, token)
  expect(resp.status).toBe(303)
  const c = responseCookies(resp).find((c) => c.name === LOCAL_COOKIE)
  if (c === undefined) throw new Error("no session cookie")
  return `${c.name}=${c.value}`
}

/** LocalUI: the headers the UI sends with a local session's cookie. */
const localUI = (cookie: string, origin: string): Record<string, string> => ({
  Cookie: cookie,
  "X-Localbase-Ui": "1",
  Origin: origin,
  "Sec-Fetch-Site": "same-origin"
})

describe("a local sign-out", () => {
  test("that failed does not say signed out", async () => {
    const g = await newLocalGateway()
    const cookie = await localCookie(g)
    await Effect.runPromise(g.store.close)
    const r = await g.fetch("/app/logout", { method: "POST", headers: localUI(cookie, g.url) })
    expect([r.status, r.headers.get("retry-after") ?? "", responseCookies(r).length]).toEqual([
      503,
      expect.stringMatching(/.+/),
      0
    ])
  })

  test("with the database working, it's gone", async () => {
    const g = await newLocalGateway()
    const cookie = await localCookie(g)
    const r = await g.fetch("/app/logout", { method: "POST", headers: localUI(cookie, g.url) })
    const cookies = responseCookies(r)
    expect([r.status, cookies.length]).toEqual([204, 1])
    expect(cookies[0]?.raw).toMatch(/Max-Age=0|Max-Age=-|Expires=Thu, 01 Jan 1970/)
  })
})

// A local sign-in link that can't be read isn't called expired, and isn't a bad try.
test("a local link that cannot be read is not expired", async () => {
  const g = await newLocalGateway()
  const token = await Effect.runPromise(issueLocalLink(g.store.sql))
  await Effect.runPromise(g.store.close)
  for (let i = 0; i < 20; i++) {
    // more than the limit on bad tries
    const r = await redeem(g, token)
    const body = await r.text()
    expect([i, r.status, body, r.headers.get("retry-after"), responseCookies(r).length]).toEqual([
      i,
      503,
      "busy page",
      "5",
      0
    ])
  }
})
