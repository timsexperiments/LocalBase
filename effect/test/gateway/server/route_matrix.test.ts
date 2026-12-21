// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * route_matrix_test.go: no request without a credential, or with a key that has no permissions,
 * reaches a handler it may not use, whatever its method, path tricks, headers or the instance token,
 * and nothing it sends is read before authentication.
 */
import { describe, expect, test } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { lockScoped } from "../../../src/root/lock.ts"
import { listAPIKeys } from "../../../src/store/keys.ts"
import { CHAT_MODEL, type RawResponse } from "../gatewaytest.ts"
import {
  directAccess,
  gatewayPatterns,
  type Matrix,
  newMatrix,
  isPublicPath,
  isSignInPath,
  MATRIX_METHODS,
  matrixPaths,
  pageHasMethod,
  patternPath,
  PUBLIC_ROUTES,
  SIGN_IN_ROUTES,
  TOKEN_ROUTES,
  uiPatterns
} from "./matrix.ts"

const allPaths = () => matrixPaths([...gatewayPatterns(), ...uiPatterns()])

/** checkAnonymous: what a request with no credential may get; "" when it is allowed. */
const checkAnonymous = (method: string, path: string, r: RawResponse, browser: boolean): string => {
  const isUIPage = path.startsWith("/app/") && !isSignInPath(path) && !isPublicPath(path)
  const bad = (want: string) => `${method} ${path}: ${r.status} ${r.body.slice(0, 120)}, want ${want}`
  if (method === "OPTIONS" && !isSignInPath(path)) return r.status === 403 ? "" : bad("403")
  if (isPublicPath(path))
    return [200, 301, 302, 307, 404, 405, 503].includes(r.status) ? "" : bad("a public route's answer")
  if (TOKEN_ROUTES.includes(path)) return r.status === 404 ? "" : bad("404")
  if (isSignInPath(path)) {
    const allowed = [401, 403, 404, 405, ...(browser ? [200, 303] : [])]
    if (!allowed.includes(r.status)) return bad(`one of ${allowed}`)
    if (path.startsWith("/app/api") && ![401, 403, 404].includes(r.status)) return bad("401, 403 or 404")
    return ""
  }
  if (isUIPage) {
    if (!pageHasMethod(uiPatterns(), path, method)) return r.status === 404 || r.status === 405 ? "" : bad("404 or 405")
    if (browser && r.status === 303)
      return r.headers.get("location") === "/app/login" ? "" : bad("a redirect to /app/login")
    if (!browser && r.status === 401) return ""
    return bad("sign-in")
  }
  return r.status === 401 || r.status === 405 ? "" : bad("401 or 405")
}

const bodyAllowed = (method: string, path: string, browser: boolean) =>
  browser && method === "POST" && (path === "/app/login/magic" || path === "/magic-link/callback")

const checkNoSideEffects = async (m: Matrix, keys = 1) => {
  expect(m.g.llm.snapshot().state).toBe("idle")
  expect(m.g.server.runs.activeCount()).toBe(0)
  expect((await Effect.runPromise(listAPIKeys(m.g.store.sql))).length).toBe(keys)
}

test("route classes name real routes", () => {
  const all = [...gatewayPatterns(), ...uiPatterns()]
  for (const p of PUBLIC_ROUTES) expect(all).toContain(p)
  for (const p of [...SIGN_IN_ROUTES, ...TOKEN_ROUTES]) expect(all).toContain(p)
  for (const path of allPaths().keys()) {
    if (!isPublicPath(path)) continue
    const matched = all.some(
      (p) => PUBLIC_ROUTES.includes(p) && (patternPath(p) === path || (patternPath(p) === "" && path === "/"))
    )
    expect(`${path}: ${matched}`).toBe(`${path}: true`)
  }
})

describe("anonymous route matrix", () => {
  for (const [name, access, host] of [
    ["no browser access", undefined, ""],
    ["direct browser access", directAccess(), "lb.example"]
  ] as const) {
    test(
      name,
      async () => {
        const m = await newMatrix(access)
        const browser = access !== undefined
        const paths = allPaths()
        expect(paths.size).toBeGreaterThanOrEqual(80)
        const problems: Array<string> = []
        for (const path of paths.keys()) {
          for (const method of MATRIX_METHODS) {
            m.bodyRead = 0
            const r = await m.send(method, path, host)
            const p = checkAnonymous(method, path, r, browser)
            if (p !== "") problems.push(p)
            if (m.bodyRead !== 0 && !bodyAllowed(method, path, browser)) {
              problems.push(`${method} ${path}: ${m.bodyRead} request body bytes were read before authentication`)
            }
          }
        }
        expect(problems).toEqual([])
        await checkNoSideEffects(m)
      },
      120_000
    )
  }
})

test("method overrides change nothing", async () => {
  const m = await newMatrix()
  const problems: Array<string> = []
  for (const path of allPaths().keys()) {
    for (const method of ["GET", "POST"]) {
      const base = await m.send(method, path)
      for (const to of ["GET", "POST", "DELETE", "OPTIONS"]) {
        for (const h of ["X-HTTP-Method-Override", "X-Method-Override", "X-HTTP-Method"]) {
          const r = await m.send(method, path, "", { [h]: to })
          if (r.status !== base.status)
            problems.push(`${method} ${path} with ${h}: ${to}: ${r.status}, without ${base.status}`)
        }
        const sep = path.includes("?") ? "&" : "?"
        const r = await m.send(method, path + sep + "_method=" + to)
        if (r.status !== base.status)
          problems.push(`${method} ${path}?_method=${to}: ${r.status}, without ${base.status}`)
        if (method === "POST") {
          const f = await m.raw(
            method,
            path,
            "",
            { "Content-Type": "application/x-www-form-urlencoded" },
            "_method=" + to
          )
          if (f.status !== 405 && f.status !== base.status) {
            problems.push(`${method} ${path} with a _method=${to} field: ${f.status}, without ${base.status}`)
          }
        }
      }
    }
  }
  expect(problems).toEqual([])
  await checkNoSideEffects(m)
}, 300_000)

test("anonymous cannot tell which models exist", async () => {
  const m = await newMatrix()
  for (const form of [
    "/_localbase/models/%s",
    "/_localbase/models/%s/placement",
    "/_localbase/models/%s/unload",
    "/v1/models/%s"
  ]) {
    for (const method of MATRIX_METHODS) {
      const known = await m.send(method, form.replace("%s", CHAT_MODEL))
      const unknown = await m.send(method, form.replace("%s", "no-such-model"))
      expect(`${method} ${form}: ${known.status} ${known.body}`).toBe(
        `${method} ${form}: ${unknown.status} ${unknown.body}`
      )
    }
  }
}, 60_000)

test("a key without permissions is refused like anyone else", async () => {
  const m = await newMatrix()
  const problems: Array<string> = []
  for (const path of matrixPaths(gatewayPatterns()).keys()) {
    if (isPublicPath(path) || isSignInPath(path) || TOKEN_ROUTES.includes(path)) continue
    for (const method of MATRIX_METHODS) {
      const r = await m.send(method, path, "", { Authorization: "Bearer " + m.noScopes })
      const say = (want: string) =>
        problems.push(`${method} ${path}: ${r.status} ${r.body.slice(0, 200)}, want ${want}`)
      const ownWork = path.startsWith("/_localbase/runs")
      if (method === "OPTIONS") {
        if (r.status !== 403) say("403")
      } else if (ownWork) {
        if (
          r.status >= 200 &&
          r.status < 300 &&
          !(path === "/_localbase/runs" && (method === "GET" || method === "HEAD"))
        ) {
          say("a refusal")
        }
      } else if (path.endsWith("/not-a-voice") || path === "/_localbase/voices/") {
        if (r.status !== 404) say("404")
      } else if (path === "/openapi.json" && (method === "GET" || method === "HEAD")) {
        if (r.status !== 200) say("200")
      } else if (path === "/_localbase/usage" && method === "GET") {
        if (r.status !== 501) say("501")
      } else if (r.status !== 403 && r.status !== 405) {
        say("403 or 405")
      }
    }
  }
  expect(problems).toEqual([])
  await checkNoSideEffects(m)
}, 120_000)

test("path tricks reach no protected handler", async () => {
  const m = await newMatrix()
  const targets = [
    "//v1/models",
    "/v1//models",
    "/v1/./models",
    "/v1/../v1/models",
    "/./v1/models",
    "/app/../v1/models",
    "/health/../v1/models",
    "/health/../_localbase/api-keys",
    "/app/assets/../../v1/models",
    "/app/assets/..%2f..%2fv1/models",
    "/%2e%2e/v1/models",
    "/v1/%2e%2e/v1/models",
    "/v1%2fmodels",
    "/v1/models%2f..%2f..%2f_localbase%2fapi-keys",
    "/%76%31/models",
    "/v1/models/",
    "/v1/models.",
    "/v1/models/.",
    "/v1/models/..",
    "/v1/models%00",
    "/v1/models%20",
    "/_localbase/api-keys/",
    "/_localbase/api-keys.",
    "/_localbase/api-keys%2f",
    "/_LOCALBASE/api-keys",
    "/V1/MODELS",
    "/v1/Models",
    "/v1/m%CE%BFdels",
    "/v1%EF%BC%8Fmodels",
    "/_localbase%EF%BC%8Fapi-keys",
    "/app/api/../../v1/models",
    "/app/api/..%2f..%2fv1/models",
    "/app/api//_localbase/api-keys",
    "/app/api/_localbase/api-keys/",
    "/app/api/_localbase%2fapi-keys",
    "/app/api/_localbase/voices/..%2f..%2fapi-keys",
    "/app/api/_localbase/voices/..%2Faudio",
    "/app/api/_localbase/runs/../events",
    "/app/api/v1/videos/../../_localbase/api-keys/content",
    "/app/session/../api/_localbase/api-keys",
    "http://internal/v1/models",
    "http://internal/_localbase/api-keys"
  ]
  const problems: Array<string> = []
  for (const target of targets) {
    for (const method of MATRIX_METHODS) {
      m.bodyRead = 0
      const r = await m.send(method, target)
      if (m.bodyRead !== 0) problems.push(`${method} ${target}: ${m.bodyRead} request body bytes were read`)
      if ([301, 302, 307, 308].includes(r.status)) {
        const loc = r.headers.get("location") ?? ""
        if (loc.includes("://") || loc.startsWith("//")) problems.push(`${method} ${target}: redirected to ${loc}`)
      } else if (![400, 401, 403, 404, 405].includes(r.status)) {
        problems.push(`${method} ${target}: ${r.status} ${r.body.slice(0, 200)}`)
      }
    }
  }
  expect(problems).toEqual([])
  await checkNoSideEffects(m)
}, 120_000)

test("upgrade headers change nothing", async () => {
  const m = await newMatrix()
  const upgrades = [
    {
      Connection: "Upgrade",
      Upgrade: "websocket",
      "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": Buffer.from("the sample nonce").toString("base64")
    },
    { Connection: "Upgrade, HTTP2-Settings", Upgrade: "h2c", "HTTP2-Settings": "AAMAAABkAAQAAP__" }
  ]
  for (const path of [
    "/v1/models",
    "/_localbase/api-keys",
    "/_localbase/models",
    "/app/api/_localbase/api-keys",
    "/_localbase/runs"
  ]) {
    for (const h of upgrades) {
      for (const method of ["GET", "POST"]) {
        const r = await m.send(method, path, "", h)
        expect(`${method} ${path} ${h.Upgrade}: ${[401, 405].includes(r.status)}`).toBe(
          `${method} ${path} ${h.Upgrade}: true`
        )
      }
    }
  }
}, 60_000)

test("conditional requests change nothing", async () => {
  const m = await newMatrix()
  const cond = [
    { Range: "bytes=0-0" },
    { "If-None-Match": "*" },
    { "If-Modified-Since": "Mon, 02 Jan 2006 15:04:05 GMT" },
    { "If-Range": "x", Range: "bytes=0-0" },
    { "If-Match": "*" },
    { "If-Unmodified-Since": "Mon, 02 Jan 2006 15:04:05 GMT" }
  ]
  for (const path of [
    "/v1/models",
    "/_localbase/api-keys",
    "/_localbase/models",
    "/v1/videos/00000000-0000-0000-0000-000000000000/content",
    "/_localbase/voices/voice-000000000000/audio",
    "/app/lab/voices/preview",
    "/app/lab/results/x",
    "/app/voices/x/audio"
  ]) {
    for (const h of cond) {
      const r = await m.send("GET", path, "", h)
      expect(`GET ${path} ${JSON.stringify(h)}: ${r.status}`).toBe(`GET ${path} ${JSON.stringify(h)}: 401`)
    }
  }
}, 60_000)

const TOKEN_EXCEPTIONS = ["POST /_localbase/usage", "POST /_localbase/update", "POST /_localbase/model-management"]

test("the instance token opens only its own routes", async () => {
  const m = await newMatrix()
  const scope = await Effect.runPromise(Scope.make())
  try {
    await Effect.runPromise(lockScoped(m.g.root, "127.0.0.1", 1).pipe(Scope.provide(scope)))
    const withToken = { "X-Localbase-Instance-Token": m.g.root.instance?.instanceToken ?? "" }
    const seen = new Set<string>()
    const problems: Array<string> = []
    for (const path of matrixPaths(gatewayPatterns()).keys()) {
      if (TOKEN_ROUTES.includes(path)) continue
      for (const method of MATRIX_METHODS) {
        const without = await m.send(method, path)
        const w = await m.send(method, path, "", withToken)
        if (w.status === without.status) continue
        if (!TOKEN_EXCEPTIONS.includes(`${method} ${path}`)) {
          problems.push(`${method} ${path}: ${w.status} with the instance token, ${without.status} without`)
        }
        seen.add(`${method} ${path}`)
      }
    }
    for (const r of TOKEN_EXCEPTIONS) if (!seen.has(r)) problems.push(`${r} no longer answers the token differently`)
    expect(problems).toEqual([])
    const post = (action: string, headers: Record<string, string>) =>
      m.raw(
        "POST",
        "/_localbase/model-management",
        "",
        { "Content-Type": "application/json", ...headers },
        `{"modelId":"${CHAT_MODEL}","action":"${action}"}`
      )
    expect((await post("cancel", withToken)).status).toBe(409)
    expect((await post("cancel", {})).status).toBe(401)
    for (const action of ["install", "uninstall", "enable", "disable", "activate"]) {
      expect(`${action}: ${(await post(action, withToken)).status}`).toBe(`${action}: 403`)
      expect(`${action}: ${(await post(action, {})).status}`).toBe(`${action}: 401`)
    }
    await checkNoSideEffects(m)
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void))
  }
}, 120_000)
