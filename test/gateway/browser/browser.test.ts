// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Signing in from this computer, and what a signed-in page's requests become on their way to the API. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { type Permission, PERMISSIONS } from "../../../src/auth/auth.ts"
import { issueLocalLink, LOCAL_COOKIE, LOCAL_ONCE_PATH } from "../../../src/auth/local.ts"
import { withLookupState } from "../../../src/auth/lookup.ts"
import { randomToken } from "../../../src/auth/users.ts"
import { type AuthRequest, responseCookies } from "../../../src/auth/web.ts"
import { Access } from "../../../src/gateway/browser/browser.ts"
import { LOCAL_REDEEM_FAILURES, localPrincipal } from "../../../src/gateway/browser/local.ts"
import { BrowserPrincipal } from "../../../src/gateway/httpx/principal.ts"
import { cases, directAccess, type Gateway, newGateway, person, SIGN_IN_HOST } from "../gatewaytest.ts"

const link = (g: Gateway) => Effect.runPromise(issueLocalLink(g.store.sql))
const BROWSER_INFERENCE = [
  "GET /_localbase/models",
  "POST /v1/chat/completions",
  "POST /v1/embeddings",
  "POST /v1/images/generations",
  "POST /v1/audio/speech",
  "POST /v1/audio/transcriptions",
  "POST /v1/videos"
]
const PROXIED = { "X-Forwarded-For": "203.0.113.9" }

describe("a local link", () => {
  test("signs in with a cookie only this gateway's own pages send", async () => {
    const g = await newGateway()
    const r = await g.redeem(await link(g))
    expect([r.status, r.headers.get("location"), await r.text()]).toEqual([303, "/app", ""])
    const cookie = responseCookies(r).find((c) => c.name === LOCAL_COOKIE)!.raw
    for (const attribute of ["HttpOnly", "SameSite=Strict", "Path=/"]) expect(cookie).toContain(attribute)
    for (const attribute of ["Secure", "Domain"]) expect(cookie).not.toContain(attribute)
  })

  test("can only be guessed at a few times a minute, by nobody but the person here", async () => {
    const g = await newGateway({ whole: true })
    const guess = async (headers = {}) => (await g.redeem(randomToken(32), headers)).status
    for (let i = 0; i < LOCAL_REDEEM_FAILURES; i++) expect(await guess()).toBe(410)
    const good = await link(g)
    const limited = await g.redeem(good)
    expect([limited.status, Number(limited.headers.get("retry-after")) > 0]).toEqual([429, true])
    g.server.access.localFails.start = Date.now() - 60_000
    for (let i = 0; i < LOCAL_REDEEM_FAILURES + 2; i++) expect(await guess(PROXIED)).toBe(403)
    expect((await g.redeem(good)).status).toBe(303)
  })

  test("can't be blocked by another site posting guesses", async () => {
    const g = await newGateway({ whole: true })
    const good = await link(g)
    for (let i = 0; i <= LOCAL_REDEEM_FAILURES; i++)
      expect((await g.redeem(good, { Origin: "http://attacker.example" })).status).toBe(410)
    expect((await g.redeem(good)).status).toBe(303)
  })

  test("has a page of its own, for this computer only", async () => {
    const g = await newGateway({ whole: true })
    const page = async (method: string, headers = {}) => {
      const r = await g.send(method, LOCAL_ONCE_PATH, { headers })
      return [r.status, r.headers.get("cache-control")]
    }
    expect(await page("GET")).toEqual([200, "no-store"])
    expect((await page("PUT"))[0]).toBe(405)
    expect((await page("GET", { ...PROXIED, Accept: "text/html" }))[0]).toBe(403)
  })
})

test.each<[string, string, (g: Gateway) => Promise<unknown>]>([
  ["a local link through a proxy", "auth.local-login-refused", (g) => g.redeem(randomToken(32), PROXIED)],
  [
    "a sign-in while the provider is unreachable",
    "http.request",
    (g) => g.send("GET", "/app/login?provider=idp", { headers: { Host: SIGN_IN_HOST } })
  ]
])("a flood of %s can't fill the log, and is summed up", async (_, event, ask) => {
  const g = await newGateway({ signIn: PERMISSIONS })
  for (let i = 0; i < 25; i++) await ask(g)
  expect(g.logs.events(event).length).toBe(20)
  await Effect.runPromise(Effect.provide(g.server.logHeldBack(), g.logs.layer))
  const summary = event === "http.request" ? "http.anonymous-summary" : "auth.local-login-refused-summary"
  expect(g.logs.events(summary).map(({ ann }) => ann["count"] ?? ann["held_back"])).toEqual([5])
})

test("a request that came through a proxy or for another host can't sign in or use a local session", async () => {
  const g = await newGateway({ whole: true })
  const session = await g.localSession()
  const paths = ["/app/session", "/app/api/_localbase/models"]
  const reads = (path: string, headers = {}) => g.send("GET", path, { headers: { ...session, ...headers } })
  for (const marker of [
    PROXIED,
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
  ] as ReadonlyArray<Record<string, string>>) {
    const redeemed = await g.redeem(await link(g), marker)
    expect([marker, redeemed.status, redeemed.headers.getSetCookie()]).toEqual([marker, 403, []])
    for (const path of paths) expect([401, 403]).toContain((await reads(path, marker)).status)
  }
  const withoutPeer: AuthRequest = { method: "GET", url: "/app", host: new URL(g.url).host, headers: session }
  expect(await Effect.runPromise(withLookupState(localPrincipal(g.server.access, withoutPeer)))).toBeUndefined()
  for (const path of paths) expect([path, (await reads(path)).status]).toEqual([path, 200])
  expect((await reads("/app/session")).json).toMatchObject({ localSession: true, permissions: [...PERMISSIONS] })
})

test("a session reaches what the browser may call, from the UI's own requests, until it signs out", async () => {
  const g = await newGateway({ whole: true })
  const ui = await g.localSession()
  const { Cookie } = ui
  for (const [method, path, headers, status] of [
    ["GET", "/app/api/_localbase/models", ui, 200],
    ["GET", "/app/api/_localbase/models", { Cookie }, 403],
    ["POST", "/app/session", ui, 405],
    ["GET", "/app/logout", ui, 403],
    ["POST", "/app/logout", { Cookie }, 403],
    ["GET", "/app/session", ui, 200],
    ["POST", "/app/logout", ui, 204],
    ["GET", "/app/session", ui, 401],
    ["GET", "/app/api/_localbase/models", ui, 401]
  ] as ReadonlyArray<[string, string, Record<string, string>, number]>) {
    const marker = headers === ui
    expect([method, path, marker, (await g.send(method, path, { headers })).status]).toEqual([
      method,
      path,
      marker,
      status
    ])
  }
})

test("a session reaches nothing the UI has no use for, though a key may", async () => {
  const g = await newGateway({ signIn: PERMISSIONS })
  const signedIn = { ...(await g.session()), Host: SIGN_IN_HOST }
  for (const headers of [signedIn, await g.localSession()]) {
    for (const [method, path] of [
      ["GET", "/v1/models"],
      ["POST", "/v1/responses"],
      ["GET", "/metrics"],
      ["GET", "/_localbase/instance"]
    ] as const)
      expect([path, (await g.send(method, "/app/api" + path, { headers })).status]).toEqual([path, 404])
    expect((await g.send("GET", "/app/api/_localbase/models", { headers })).status).toBe(200)
  }
  expect((await g.send("GET", "/v1/models", { token: await g.key("models:read") })).status).toBe(200)
})

test.each<[Permission, string]>([
  ["models:read", "GET /_localbase/models"],
  ["inference:chat", "POST /v1/chat/completions"],
  ["inference:embeddings", "POST /v1/embeddings"],
  ["inference:image", "POST /v1/images/generations"],
  ["inference:speech", "POST /v1/audio/speech"],
  ["inference:transcription", "POST /v1/audio/transcriptions"],
  ["inference:video", "POST /v1/videos"]
])("a person signed in with only %s reaches %s and no other of these", async (permission, own) => {
  const g = await newGateway({ whole: true, access: directAccess(permission) })
  const headers = { ...(await g.session()), Host: SIGN_IN_HOST }
  const allowed: Array<string> = []
  for (const route of BROWSER_INFERENCE) {
    const [method, path] = route.split(" ") as [string, string]
    const r = await g.send(method, "/app/api" + path, { headers })
    if (r.status !== 403) allowed.push(route)
  }
  expect(allowed).toEqual([own])
})

test("without browser sign-in, pages people open explain it and the API paths just refuse", async () => {
  const g = await newGateway({ whole: true })
  const get = (path: string, headers = {}) => g.send("GET", path, { headers })
  const page = await get("/app/login", { Accept: "text/html" })
  expect([page.status, page.body]).toEqual([403, expect.stringContaining("<html")])
  expect((await get("/app/login")).status).toBe(401)
  for (const path of ["/app/session", "/app/api/_localbase/models"]) {
    const { status, error } = await get(path, { Accept: "text/html" })
    expect([path, status, error.code]).toEqual([path, 401, "ui_access_denied"])
  }
})

describe("a page's request goes on", () => {
  /** What the API behind the browser layer sees of a request for target. */
  const forwarded = async (target: string, query = "", headers = {}) => {
    const g = await newGateway()
    let seen: { readonly url: string; readonly headers: Headers; readonly as: string | undefined } | undefined
    const access = new Access({
      ...g.server.access.opts,
      handler: (r) =>
        Effect.map(BrowserPrincipal, (p) => {
          seen = { url: r.url, headers: new Headers(r.headers as Record<string, string>), as: p?.id }
          return new Response()
        })
    })
    const request: AuthRequest = { method: "GET", url: `/app/api/x?${query}`, host: "x", headers: new Headers(headers) }
    await Effect.runPromise(access.forwardAsBrowser(request, person("someone"), target))
    return seen!
  }

  test("as the person, without any of the credentials it came with", async () => {
    const { headers, as } = await forwarded("/_localbase/models", "", {
      Cookie: "a=b",
      Authorization: "Bearer lb-not-a-key",
      "X-Api-Key": "lb-not-a-key",
      "X-Localbase-Ui": "1",
      "Cf-Access-Jwt-Assertion": "x",
      "Accept-Language": "en"
    })
    expect([as, Object.fromEntries(headers)]).toEqual(["someone", { "accept-language": "en" }])
  })

  cases<[target: string, query: string, url: string]>(
    [
      ["/_localbase/models/m/admission", "assumeInstalled=1&x=2", "/_localbase/models/m/admission?assumeInstalled=1"],
      ["/_localbase/models/m/unload", "wait=false&x=1", "/_localbase/models/m/unload?wait=false"],
      ["/_localbase/models/m", "wait=false&x=1", "/_localbase/models/m"],
      ["/_localbase/runs/r1/events", "after=5&x=1", "/_localbase/runs/r1/events?after=5"],
      ["/_localbase/runs/r1/events/more", "after=5", "/_localbase/runs/r1/events/more"],
      [
        "/_localbase/usage",
        "range=7d&group=model&group=route&x=1",
        "/_localbase/usage?group=model&group=route&range=7d"
      ],
      ["/_localbase/models/a?b#c%d", "", "/_localbase/models/a%3Fb%23c%25d"]
    ],
    async (target, query, url) => expect((await forwarded(target, query)).url).toBe(url)
  )
})

describe("the local sessions API", () => {
  const PATH = "/_localbase/local-sessions"

  test("lists and revokes, never stored and never with a token", async () => {
    const g = await newGateway()
    const token = await g.key("sessions:read", "sessions:revoke")
    await g.localSession()
    await g.localSession()
    const list = await g.send("GET", PATH, { token })
    expect([list.status, list.headers.get("cache-control"), list.json.sessions.length]).toEqual([200, "no-store", 2])
    expect(list.body).not.toContain("token")
    const one = { action: "revoke", id: list.json.sessions[0].id }
    for (const [body, revoked] of [
      [one, 1],
      [one, 0],
      [{ action: "revoke-all", other: 1 }, 1]
    ] as const)
      expect((await g.post(PATH, body, token)).json).toEqual({ revoked })
    for (const bad of [
      `{"action":"revoke"}`,
      `{"action":"revoke-all","id":"x"}`,
      `{"action":1}`,
      `{`,
      `\ufeff{"action":"revoke-all"}`,
      "x".repeat(1025)
    ]) {
      const { status, body } = await g.post(PATH, bad, token)
      expect([bad, status, body]).toEqual([bad, 400, expect.stringContaining("Invalid local session payload.")])
    }
    const put = await g.send("PUT", PATH, { token })
    expect([put.status, put.headers.get("allow")]).toEqual([405, "GET, POST"])
  })

  test("takes the permission for what is asked", async () => {
    const g = await newGateway()
    const token = await g.key("sessions:read")
    const anonymous = await g.send("GET", PATH)
    expect([anonymous.status, anonymous.headers.get("www-authenticate")]).toEqual([401, "Bearer"])
    expect((await g.send("GET", PATH, { token })).status).toBe(200)
    expect((await g.post(PATH, { action: "revoke-all" }, token)).status).toBe(403)
  })
})
