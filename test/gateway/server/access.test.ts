// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Who may reach what, over every route: nothing a request without the right credential sends reaches a
 * handler or is read, whatever its method, path or headers, and a lookup that fails is never a refusal.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { PERMISSIONS } from "../../../src/auth/auth.ts"
import { SESSION_COOKIE } from "../../../src/auth/browser.ts"
import { issueLocalLink, localSessionCookie } from "../../../src/auth/local.ts"
import { createSession } from "../../../src/auth/users.ts"
import { responseCookies } from "../../../src/auth/web.ts"
import type { LoginPages } from "../../../src/gateway/browser/local.ts"
import { type RouteSpec, routeSpecs } from "../../../src/gateway/table.ts"
import { listAPIKeys } from "../../../src/store/keys.ts"
import {
  CHAT_MODEL,
  directAccess,
  newGateway,
  PROVIDER,
  type RawResponse,
  SIGN_IN_HOST,
  SIGN_IN_ORIGIN,
  uiHeaders
} from "../gatewaytest.ts"
import {
  gatewayPatterns,
  isPublicPath,
  isSignInPath,
  type Matrix,
  MATRIX_METHODS,
  matrixPaths,
  newMatrix,
  pageHasMethod,
  patternPath,
  TOKEN_ROUTES,
  uiPatterns
} from "./matrix.ts"

const allPaths = () => [...matrixPaths([...gatewayPatterns(), ...uiPatterns()]).keys()]
const guardedPaths = () =>
  [...matrixPaths(gatewayPatterns()).keys()].filter(
    (p) => !isPublicPath(p) && !isSignInPath(p) && !TOKEN_ROUTES.includes(p)
  )

const told = (method: string, path: string, r: RawResponse) => `${method} ${path}: ${r.status} ${r.body.slice(0, 160)}`

const expectNothingHappened = async (m: Matrix) => {
  expect(m.g.llm.snapshot().state).toBe("idle")
  expect(m.g.server.runs.activeCount()).toBe(0)
  expect((await Effect.runPromise(listAPIKeys(m.g.store.sql))).length).toBe(1)
}

/** The statuses a request with no credential may get. */
const anonymousMayGet = (method: string, path: string, browser: boolean): ReadonlyArray<number> => {
  if (method === "OPTIONS" && !isSignInPath(path)) return [403]
  if (isPublicPath(path)) return [200, 301, 302, 307, 404, 405, 503]
  if (TOKEN_ROUTES.includes(path)) return [404]
  if (path.startsWith("/app/api")) return [401, 403, 404]
  if (isSignInPath(path)) return [401, 403, 404, 405, ...(browser ? [200, 303] : [])]
  if (!path.startsWith("/app/")) return [401, 405]
  if (!pageHasMethod(uiPatterns(), path, method)) return [404, 405]
  return browser ? [303] : [401]
}

describe("without a credential", () => {
  test.each([
    ["no browser access", undefined, ""],
    ["direct browser access", directAccess("models:read"), SIGN_IN_HOST]
  ] as const)(
    "%s: no route is reached and no body is read",
    async (_name, access, host) => {
      const m = await newMatrix(access)
      const readsAForm = (method: string, path: string) =>
        access !== undefined && method === "POST" && ["/app/login/magic", "/magic-link/callback"].includes(path)
      const paths = allPaths()
      expect(paths.length).toBeGreaterThanOrEqual(80)
      const problems: Array<string> = []
      for (const path of paths) {
        for (const method of MATRIX_METHODS) {
          m.bodyRead = 0
          const r = await m.send(method, path, host)
          const signIn = path.startsWith("/app/") && !isSignInPath(path) && r.status === 303
          if (!anonymousMayGet(method, path, access !== undefined).includes(r.status))
            problems.push(told(method, path, r))
          if (signIn && r.headers.get("location") !== "/app/login")
            problems.push(`${path}: ${r.headers.get("location")}`)
          if (m.bodyRead !== 0 && !readsAForm(method, path))
            problems.push(`${method} ${path}: ${m.bodyRead} bytes read`)
        }
      }
      expect(problems).toEqual([])
      await expectNothingHappened(m)
    },
    120_000
  )

  test("no header makes a request something else", async () => {
    const m = await newMatrix()
    const overrides = ["X-HTTP-Method-Override", "X-Method-Override", "X-HTTP-Method"].flatMap((h) =>
      ["GET", "POST", "DELETE", "OPTIONS"].map((to) => ({ [h]: to }))
    )
    const headers: ReadonlyArray<Record<string, string>> = [
      ...overrides,
      {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ=="
      },
      { Connection: "Upgrade, HTTP2-Settings", Upgrade: "h2c", "HTTP2-Settings": "AAMAAABkAAQAAP__" },
      { Range: "bytes=0-0" },
      { "If-None-Match": "*" },
      { "If-Modified-Since": "Mon, 02 Jan 2006 15:04:05 GMT" },
      { "If-Match": "*" }
    ]
    const problems: Array<string> = []
    for (const path of [
      "/v1/models",
      "/v1/chat/completions",
      "/v1/videos/00000000-0000-0000-0000-000000000000/content",
      "/_localbase/api-keys",
      "/_localbase/runs",
      "/_localbase/voices/voice-000000000000/audio",
      "/app/api/_localbase/api-keys",
      "/app/voices/x/audio"
    ]) {
      for (const method of ["GET", "POST"]) {
        const plain = await m.send(method, path)
        for (const h of headers) {
          const r = await m.send(method, path, "", h)
          if (r.status !== plain.status) problems.push(`${JSON.stringify(h)} ${told(method, path, r)}`)
        }
        for (const to of ["GET", "POST", "DELETE"]) {
          const r = await m.send(method, `${path}?_method=${to}`)
          if (r.status !== plain.status) problems.push(`_method=${to} ${told(method, path, r)}`)
        }
      }
    }
    expect(problems).toEqual([])
    await expectNothingHappened(m)
  }, 60_000)

  test("nobody learns which models exist", async () => {
    const m = await newMatrix()
    for (const form of ["/_localbase/models/%s", "/_localbase/models/%s/unload", "/v1/models/%s"]) {
      for (const method of MATRIX_METHODS) {
        const [known, unknown] = [CHAT_MODEL, "no-such-model"].map((id) => m.send(method, form.replace("%s", id)))
        expect([method, form, (await known!).status, (await known!).body]).toEqual([
          method,
          form,
          (await unknown!).status,
          (await unknown!).body
        ])
      }
    }
  }, 60_000)

  test("no spelling of a path reaches a protected handler", async () => {
    const m = await newMatrix()
    const problems: Array<string> = []
    for (const target of [
      "//v1/models",
      "/v1//models",
      "/v1/./models",
      "/app/../v1/models",
      "/health/../_localbase/api-keys",
      "/app/assets/../../v1/models",
      "/app/assets/..%2f..%2fv1/models",
      "/%2e%2e/v1/models",
      "/v1%2fmodels",
      "/v1/models%2f..%2f..%2f_localbase%2fapi-keys",
      "/%76%31/models",
      "/v1/models/..",
      "/v1/models%00",
      "/v1/models%20",
      "/_localbase/api-keys.",
      "/_localbase/api-keys%2f",
      "/_LOCALBASE/api-keys",
      "/V1/MODELS",
      "/v1/m%CE%BFdels",
      "/v1%EF%BC%8Fmodels",
      "/app/api/../../v1/models",
      "/app/api/..%2f..%2fv1/models",
      "/app/api//_localbase/api-keys",
      "/app/api/_localbase%2fapi-keys",
      "/app/api/_localbase/voices/..%2f..%2fapi-keys",
      "/app/api/_localbase/runs/../events",
      "/app/api/v1/videos/../../_localbase/api-keys/content",
      "/app/session/../api/_localbase/api-keys",
      "http://internal/v1/models",
      "http://internal/_localbase/api-keys"
    ]) {
      for (const method of MATRIX_METHODS) {
        m.bodyRead = 0
        const r = await m.send(method, target)
        const location = r.headers.get("location") ?? ""
        if (m.bodyRead !== 0) problems.push(`${method} ${target}: ${m.bodyRead} bytes read`)
        if (location.includes("://") || location.startsWith("//")) problems.push(`${target}: redirected to ${location}`)
        if (![301, 302, 307, 308, 400, 401, 403, 404, 405].includes(r.status)) problems.push(told(method, target, r))
      }
    }
    expect(problems).toEqual([])
    await expectNothingHappened(m)
  }, 60_000)
})

test("a key with no permissions is refused on every method of every route", async () => {
  const m = await newMatrix()
  const open: Readonly<Record<string, ReadonlyArray<number>>> = {
    "GET /_localbase/runs": [200],
    "GET /_localbase/usage": [501]
  }
  const mayGet = (method: string, path: string): ReadonlyArray<number> => {
    if (method === "OPTIONS") return [403]
    if (path.startsWith("/_localbase/runs/")) return [400, 403, 404, 405]
    if (path.endsWith("/not-a-voice") || path === "/_localbase/voices/") return [404]
    return open[`${method} ${path}`] ?? [403, 405]
  }
  const problems: Array<string> = []
  for (const path of guardedPaths()) {
    for (const method of MATRIX_METHODS) {
      const r = await m.send(method, path, "", { Authorization: "Bearer " + m.noScopes })
      if (!mayGet(method, path).includes(r.status)) problems.push(told(method, path, r))
    }
  }
  expect(problems).toEqual([])
  await expectNothingHappened(m)
}, 60_000)

test("each route needs exactly the permission its row in the table names", async () => {
  const g = await newGateway({ whole: true })
  const none = await g.key()
  const needs = ({ access, methods = ["GET"], pattern }: RouteSpec): ReadonlyArray<readonly [string, string]> => {
    if (typeof access !== "object") return []
    if ("checks" in access) return Object.entries(access.checks)
    const { require } = access
    return methods
      .filter((m) => m !== "HEAD")
      .map((m) => [m, typeof require === "string" ? require : require(m, patternPath(pattern))])
  }
  const concrete: Readonly<Record<string, string>> = {
    "/": "/no-such-route",
    "/_localbase/voices/": "/_localbase/voices/voice-000000000000"
  }
  const problems: Array<string> = []
  for (const spec of routeSpecs(false)) {
    const path = concrete[spec.pattern] ?? patternPath(spec.pattern)
    if (typeof spec.access === "object") expect([spec.pattern, needs(spec).length]).not.toEqual([spec.pattern, 0])
    for (const [method, permission] of needs(spec)) {
      const status = async (token?: string) => (await g.send(method, path, token === undefined ? {} : { token })).status
      const signedIn = permission === "signed-in"
      const got = [await status(), await status(none), await status(signedIn ? none : await g.key(permission))]
      const reached = (s: number) => s !== 401 && s !== 403
      if (got[0] !== 401 || (!signedIn && got[1] !== 403) || !reached(got[2]!))
        problems.push(`${method} ${path} needs ${permission}: ${got.join(", ")}`)
    }
  }
  expect(problems).toEqual([])
}, 60_000)

test("changing a model's placement or unloading it takes models:manage, reading takes models:read", async () => {
  const g = await newGateway({ whole: true })
  const reader = await g.key("models:read")
  const manager = await g.key("models:manage")
  const path = `/_localbase/models/${CHAT_MODEL}`
  for (const [method, route, body, allowed, status, refused] of [
    ["GET", "/placement", undefined, reader, 200, manager],
    ["PUT", "/placement", "{}", manager, 200, reader],
    ["DELETE", "/placement", undefined, manager, 200, reader],
    ["POST", "/unload", undefined, manager, 404, reader]
  ] as const) {
    const got = async (token: string) => (await g.send(method, path + route, { token, body })).status
    expect([method, route, await got(refused), await got(allowed)]).toEqual([method, route, 403, status])
  }
})

describe("the instance token", () => {
  test("opens only its own routes", async () => {
    const m = await newMatrix()
    const token = await m.g.instanceToken()
    const answersIt: Array<string> = []
    for (const path of guardedPaths()) {
      for (const method of MATRIX_METHODS) {
        if ((await m.send(method, path)).status !== (await m.send(method, path, "", token)).status)
          answersIt.push(`${method} ${path}`)
      }
    }
    expect(answersIt.sort()).toEqual([
      "POST /_localbase/model-management",
      "POST /_localbase/update",
      "POST /_localbase/usage"
    ])
    const manage = async (action: string, headers: Record<string, string>) =>
      (await m.g.send("POST", "/_localbase/model-management", { body: { modelId: CHAT_MODEL, action }, headers }))
        .status
    expect([await manage("cancel", token), await manage("cancel", {})]).toEqual([409, 401])
    for (const action of ["install", "uninstall", "enable", "disable", "activate"])
      expect([action, await manage(action, token), await manage(action, {})]).toEqual([action, 403, 401])
    await expectNothingHappened(m)
  }, 60_000)

  test("reads a model's context, and nobody else does", async () => {
    const g = await newGateway({ fake: true })
    const headers = await g.instanceToken()
    const context = (model: string, h: Record<string, string>) =>
      g.send("GET", "/_localbase/model-context?model=" + model, { headers: h })
    const plan = await Effect.runPromise(g.llm.plan(CHAT_MODEL))
    const known = await context(CHAT_MODEL, headers)
    expect([known.status, known.json.contextLength]).toEqual([200, plan.budget.effective_context])
    const without = await context(CHAT_MODEL, {})
    expect([without.status, without.body]).toEqual([404, ""])
    expect((await context("no-such-model", headers)).status).toBe(404)
  })
})

describe("a credential that can't be looked up", () => {
  const RETRY = "retry-after"
  const closedMatrix = async (access?: ReturnType<typeof directAccess>) => {
    const m = await newMatrix(access)
    await Effect.runPromise(m.g.store.close)
    return m
  }
  const refusal = (r: RawResponse) =>
    [401, 403].includes(r.status) || /invalid_api_key|insufficient_permissions|\/app\/login/.test(r.body)

  test("is never said to be wrong, on any route", async () => {
    const m = await closedMatrix()
    const headers = { Authorization: "Bearer " + m.noScopes }
    const problems: Array<string> = []
    for (const path of guardedPaths()) {
      for (const method of MATRIX_METHODS) {
        if (method === "OPTIONS") continue
        const r = await m.send(method, path, "", headers)
        if (refusal(r)) problems.push(told(method, path, r))
      }
    }
    expect(problems).toEqual([])
    for (const [method, path] of [
      ["POST", "/v1/chat/completions"],
      ["POST", "/_localbase/model-management"],
      ["POST", "/_localbase/api-keys"],
      ["GET", "/v1/no-such-route"]
    ] as const) {
      const r = await m.send(method, path, "", headers)
      expect([path, r.status, r.headers.has(RETRY)]).toEqual([path, 503, true])
    }
  }, 60_000)

  test.each([
    ["a browser session", directAccess("models:read"), SIGN_IN_HOST, `${SESSION_COOKIE}=${"a".repeat(43)}`],
    ["a local session", undefined, "", `${localSessionCookie("").name}=${"a".repeat(43)}`]
  ] as const)(
    "%s is not sent to sign in, and says when to retry",
    async (_name, access, host, cookie) => {
      const m = await closedMatrix(access)
      const origin = host === "" ? m.g.url : SIGN_IN_ORIGIN
      const headers = { ...uiHeaders(cookie, origin), Accept: "text/html" }
      const pages = [...matrixPaths(uiPatterns()).keys()].filter(
        (p) =>
          p.startsWith("/app/") && !p.startsWith("/app/assets/") && !p.startsWith("/app/login") && p !== "/app/logout"
      )
      const answered = new Map<string, RawResponse>()
      for (const path of [...pages, "/app/session", "/app/api/_localbase/host", "/app/api/_localbase/models"])
        answered.set(path, await m.send("GET", path, host, headers))
      const problems = [...answered]
        .filter(([, r]) => refusal(r) || (r.headers.get("location") ?? "").includes("/app/login"))
        .map(([path, r]) => told("GET", path, r))
      expect(problems).toEqual([])
      expect([...answered.values()].filter((r) => r.status === 503).length).toBeGreaterThanOrEqual(3)
      expect(answered.get("/app/chat")?.body).toContain("We can’t check your sign-in right now")

      const fragment = await m.raw("GET", "/app/chat", host, { ...headers, "HX-Request": "true" }, "")
      expect([fragment.status, fragment.headers.has(RETRY), fragment.headers.has("hx-redirect")]).toEqual([
        503,
        true,
        false
      ])
      const signOut = await m.raw("POST", "/app/logout", host, headers, "")
      expect([signOut.status, signOut.headers.has(RETRY), signOut.headers.has("set-cookie")]).toEqual([
        503,
        true,
        false
      ])
    },
    60_000
  )

  test("a policy that can't be read is not a person without permissions", async () => {
    const m = await newMatrix(directAccess("models:read"))
    const identity = { issuer: PROVIDER, subject: "p", verifiedEmail: "person@example.com" }
    const token = await Effect.runPromise(createSession(m.g.store, "owner", identity))
    await Effect.runPromise(m.g.store.sql`DROP TABLE auth_settings`)
    const headers = uiHeaders(`${SESSION_COOKIE}=${token}`, SIGN_IN_ORIGIN)
    for (const path of ["/app/session", "/app/chat"])
      expect([path, (await m.send("GET", path, SIGN_IN_HOST, headers)).status]).toEqual([path, 503])
  })

  test("a local link that can't be read is not expired, and not a bad try", async () => {
    const page = (status: number, body: string) => new Response(body, { status })
    const pages: LoginPages = {
      loginHelp: (_r, status) => page(status, "help"),
      loginUnavailable: (_r, status) => page(status, "unavailable"),
      loginWrongAddress: () => page(403, "wrong address"),
      loginBusy: () => page(503, "busy"),
      loginOnce: () => page(200, "redeem"),
      loginExpired: (_r, status) => page(status, "expired"),
      loginTooMany: () => page(429, "too many")
    }
    const g = await newGateway({ loginPages: pages })
    const token = await Effect.runPromise(issueLocalLink(g.store.sql))
    await Effect.runPromise(g.store.close)
    const moreThanTheLimitOnBadTries = 20
    for (let i = 0; i < moreThanTheLimitOnBadTries; i++) {
      const r = await g.redeem(token)
      expect([await r.text(), r.headers.get(RETRY), responseCookies(r).length]).toEqual(["busy", "5", 0])
    }
  })
})

test("a session that is over is signed out, and signing out ends one", async () => {
  const m = await newMatrix(directAccess("models:read"))
  const headers = uiHeaders(`${SESSION_COOKIE}=${"b".repeat(43)}`, SIGN_IN_ORIGIN)
  const page = await m.send("GET", "/app/chat", SIGN_IN_HOST, headers)
  expect([page.status, page.headers.get("location")]).toEqual([303, expect.stringContaining("/app/login")])
  expect((await m.send("GET", "/app/session", SIGN_IN_HOST, headers)).status).toBe(401)

  const g = await newGateway({ whole: true })
  const signedIn = await g.localSession()
  const session = async () => (await g.send("GET", "/app/session", { headers: signedIn })).json.authenticated
  expect(await session()).toBe(true)
  const out = await g.fetch("/app/logout", { method: "POST", headers: signedIn })
  expect([out.status, responseCookies(out)[0]?.raw]).toEqual([204, expect.stringMatching(/Max-Age=0|1970/)])
  expect(await session()).not.toBe(true)
})

test("no-auth principals hold every permission", async () => {
  const g = await newGateway({ noAuth: true })
  const { status, json } = await g.send("GET", "/app/session")
  expect([status, json.authenticated, json.permissions]).toEqual([200, true, PERMISSIONS])
  expect((await g.as(undefined, "GET", "/v1/models")).status).toBe(200)
})

test("only a run's event stream, and only read, may leave out the UI's marker", async () => {
  const g = await newGateway({ signIn: PERMISSIONS })
  const { Cookie } = await g.session()
  const events = "/app/api/_localbase/runs/run_missing/events"
  const status = async (method: string, path: string, headers: Record<string, string> = {}) => {
    const r = await g.send(method, path, { headers: { Host: SIGN_IN_HOST, Cookie: Cookie!, ...headers } })
    return r.status
  }
  expect(await status("GET", events)).toBe(404)
  for (const [what, method, path, headers] of [
    ["a cross-site stream", "GET", events, { "Sec-Fetch-Site": "cross-site" }],
    ["another origin's stream", "GET", events, { Origin: "https://attacker.example" }],
    ["another route", "GET", "/app/api/_localbase/runs/run_missing", {}],
    ["the list", "GET", "/app/api/_localbase/runs", {}],
    ["a POST to it", "POST", events, { Origin: SIGN_IN_ORIGIN }],
    ["a create path named alike", "GET", "/app/api/_localbase/runs/v1/events", {}]
  ] as const) {
    expect([what, await status(method, path, headers)]).toEqual([what, 403])
  }
})
