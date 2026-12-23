// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Browser, browserOwnerId, SESSION_COOKIE } from "../../src/auth/browser.ts"
import { applyPolicy } from "../../src/auth/policyStore.ts"
import { createSession } from "../../src/auth/users.ts"
import { run, tempDir } from "../store/helpers.ts"
import { byEmail, cloudflare, count, policy, quiet, role, setup, testStore } from "./helpers.ts"
import { type Claims, FakeIdP, get, request, segment, withClaims } from "./idp.ts"

setup()

const ISSUER = "https://team.cloudflareaccess.com"
const CERTS = ISSUER + "/cdn-cgi/access/certs"

const cloudflareBrowser = async () => {
  const f = new FakeIdP()
  const fetch = (input: string, init?: RequestInit) => f.fetch(input === CERTS ? f.url + "/jwks" : input, init)
  const b = new Browser(await testStore(), tempDir(), cloudflare(["inference:chat", "models:read"]), fetch)
  const authenticate = (token: string) =>
    quiet(b.authenticate(request("GET", "/app/session", token === "" ? {} : { "Cf-Access-Jwt-Assertion": token })))
  return { b, f, authenticate }
}

const claims = (overrides: Claims = {}) => {
  const now = Math.floor(Date.now() / 1000)
  const valid = { iss: ISSUER, aud: ["aud"], sub: "user-1", email: "owner@example.com", type: "app", iat: now }
  return withClaims({ ...valid, exp: now + 3600 }, overrides)
}

describe("Cloudflare Access", () => {
  test.each<[string, Claims]>([
    ["as Cloudflare sends it", {}],
    ["for one audience", { aud: "aud" }]
  ])("an assertion %s signs its person in", async (_, change) => {
    const { b, f, authenticate } = await cloudflareBrowser()
    const { identity, owner } = await authenticate(f.sign(claims(change)))
    expect(identity).toEqual({ issuer: ISSUER, subject: "user-1", verifiedEmail: "owner@example.com" })
    expect(owner).toBe(browserOwnerId("cloudflare-access", ISSUER, "user-1"))
    expect((await quiet(b.authorize(identity!))).permissions).toEqual(["inference:chat", "models:read"])
  })

  test.each<[string, Claims]>([
    ["for another audience", { aud: ["other"] }],
    ["from another issuer", { iss: "https://other.cloudflareaccess.com" }],
    ["that has expired", { exp: Math.floor(Date.now() / 1000) - 60 }],
    ["with no expiry", { exp: undefined }],
    ["with no subject", { sub: undefined }],
    ["with no email", { email: undefined }],
    ["with an invalid email", { email: "not-an-address" }],
    ["for a non-identity", { email: "Non_Identity@example.com" }],
    ["that is not an app token", { type: "org" }],
    ["with no type", { type: undefined }],
    ["for a service token, by name", { common_name: "svc.access" }],
    ["for a service token, by id", { service_token_id: "abc" }],
    ["for a service token, by status", { service_token_status: true }],
    ["with a non-ASCII subject", { sub: "usér" }],
    ["with an overlong subject", { sub: "s".repeat(256) }]
  ])("an assertion %s signs nobody in", async (_, change) => {
    const { f, authenticate } = await cloudflareBrowser()
    expect(await authenticate(f.sign(claims(change)))).toEqual({ identity: undefined, owner: "" })
  })

  test.each<[string, (signed: string) => string]>([
    ["missing", () => ""],
    ["garbage", () => "garbage"],
    ["badly signed", (signed) => signed.slice(0, -6) + "AAAAAA"],
    ["unsigned", () => segment({ alg: "none" }) + "." + segment(claims()) + "."]
  ])("a %s assertion signs nobody in", async (_, forge) => {
    const { f, authenticate } = await cloudflareBrowser()
    expect((await authenticate(forge(f.sign(claims())))).identity).toBeUndefined()
  })

  test("has no sessions of its own: a session cookie is neither used nor cleared", async () => {
    const { b } = await cloudflareBrowser()
    const value = await run(createSession(b.store, "someone", { issuer: ISSUER, subject: "user-1", verifiedEmail: "" }))
    const cookie = { name: SESSION_COOKIE, value }
    expect((await quiet(b.authenticate(get("/app/session", cookie)))).identity).toBeUndefined()
    expect(b.cloudflareLogout()).toBe("/cdn-cgi/access/logout")
    const out = await quiet(b.logout(request("POST", "/app/logout", {}, undefined, cookie)))
    expect([out.status, out.headers.getSetCookie()]).toEqual([204, []])
    expect(await count(b.store, `SELECT COUNT(*) FROM auth_browser_sessions`)).toBe(1)
  })

  test("a policy decides by the verified address", async () => {
    const { b, f, authenticate } = await cloudflareBrowser()
    await run(
      applyPolicy(b.store, policy([role("admin", "access:manage")], [byEmail("admin", "owner@example.com", ISSUER)]))
    )
    const permissions = async (change: Claims) =>
      (await quiet(b.authorize((await authenticate(f.sign(claims(change)))).identity!))).permissions
    expect(await permissions({})).toEqual(["access:manage"])
    expect(await permissions({ sub: "user-2", email: "someone@example.com" })).toEqual([])
  })
})
