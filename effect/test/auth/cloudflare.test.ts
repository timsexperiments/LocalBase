// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/auth/cloudflare_char_test.go: Cloudflare Access, with a fake key set. */
import { describe, expect, test } from "bun:test"
import { Browser, browserOwnerId, SESSION_COOKIE } from "../../src/auth/browser.ts"
import { binding } from "../../src/auth/policy.ts"
import { applyPolicy } from "../../src/auth/policyStore.ts"
import { createSession } from "../../src/auth/users.ts"
import type { AuthRequest } from "../../src/auth/web.ts"
import { run, tempDir } from "../store/helpers.ts"
import { count, quiet, setup, TEST_ORIGIN, testStore } from "./helpers.ts"
import { FakeIdP } from "./idp.ts"

setup()

const TEAM = "team.cloudflareaccess.com"
const ISSUER = "https://" + TEAM
const AUDIENCE = "aud-tag"
const CERTS = "https://" + TEAM + "/cdn-cgi/access/certs"

const fixture = async () => {
  const f = new FakeIdP()
  const asked: Array<string> = []
  const fetch = (input: string, init?: RequestInit) => {
    asked.push(input)
    return f.fetch(input === CERTS ? f.url + "/jwks" : input, init)
  }
  const b = new Browser(
    await testStore(),
    tempDir(),
    {
      provider: { kind: "cloudflare-access", teamDomain: TEAM, audience: AUDIENCE, registrations: [] },
      origin: TEST_ORIGIN,
      permissions: ["inference:chat", "models:read"]
    },
    fetch
  )
  return { b, f, asked }
}

const claims = (overrides: Record<string, unknown> = {}) => {
  const now = Math.floor(Date.now() / 1000)
  const c: Record<string, unknown> = {
    iss: ISSUER,
    aud: [AUDIENCE],
    sub: "user-1",
    email: "owner@example.com",
    type: "app",
    iat: now,
    exp: now + 3600
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete c[k]
    else c[k] = v
  }
  return c
}

const cfRequest = (token: string, cookie = ""): AuthRequest => {
  const headers = new Headers()
  if (token !== "") headers.set("Cf-Access-Jwt-Assertion", token)
  if (cookie !== "") headers.set("Cookie", cookie)
  return { method: "GET", url: "/app/session", host: "lb.example.com", headers }
}

const seg = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url")

describe("Cloudflare Access", () => {
  test("a good assertion", async () => {
    const { b, f, asked } = await fixture()
    const { identity, owner } = await quiet(b.authenticate(cfRequest(f.sign(claims()))))
    expect(asked[0]).toBe(CERTS)
    expect(identity).toEqual({ issuer: ISSUER, subject: "user-1", verifiedEmail: "owner@example.com" })
    expect(owner).toBe(browserOwnerId("cloudflare-access", ISSUER, "user-1"))
    expect((await quiet(b.authorize(identity!))).permissions).toEqual(["inference:chat", "models:read"])
    expect((await quiet(b.authenticate(cfRequest(f.sign(claims({ sub: "user\n1" })))))).identity).toBeDefined()
    expect((await quiet(b.authenticate(cfRequest(f.sign(claims({ aud: AUDIENCE })))))).identity).toBeDefined()
    const other = await quiet(b.authenticate(cfRequest(f.sign(claims({ email: "new@example.com" })))))
    expect(other.owner).toBe(owner)
  })

  test("refusals", async () => {
    const { b, f } = await fixture()
    const cases: Record<string, Record<string, unknown>> = {
      "wrong audience": { aud: ["other"] },
      "wrong issuer": { iss: "https://other.cloudflareaccess.com" },
      expired: { exp: Math.floor(Date.now() / 1000) - 60 },
      "no expiry": { exp: undefined },
      "no subject": { sub: undefined },
      "no email": { email: undefined },
      "invalid email": { email: "not-an-address" },
      "non-identity": { email: "non_identity@example.com" },
      "non-identity, cased": { email: "Non_Identity@example.com" },
      "not an app token": { type: "org" },
      "no type": { type: undefined },
      "service token, cn": { common_name: "svc.access" },
      "service token, id": { service_token_id: "abc" },
      "service token, status": { service_token_status: true },
      "non-ASCII subject": { sub: "usér" },
      "overlong subject": { sub: "s".repeat(256) }
    }
    for (const [name, c] of Object.entries(cases))
      expect([name, await quiet(b.authenticate(cfRequest(f.sign(claims(c)))))]).toEqual([
        name,
        { identity: undefined, owner: "" }
      ])
    expect((await quiet(b.authenticate(cfRequest("")))).identity).toBeUndefined()
    expect((await quiet(b.authenticate(cfRequest("garbage")))).identity).toBeUndefined()
    const good = f.sign(claims())
    expect((await quiet(b.authenticate(cfRequest(good.slice(0, -6) + "AAAAAA")))).identity).toBeUndefined()
    expect(
      (await quiet(b.authenticate(cfRequest(seg({ alg: "none" }) + "." + seg(claims()) + ".")))).identity
    ).toBeUndefined()
    const rs512 = seg({ alg: "RS512", kid: "k1" }) + "." + seg(claims()) + "." + Buffer.from("x").toString("base64url")
    expect((await quiet(b.authenticate(cfRequest(rs512)))).identity).toBeUndefined()
  })

  test("has no local sessions", async () => {
    const { b } = await fixture()
    const token = await run(createSession(b.store, "someone", { issuer: ISSUER, subject: "user-1", verifiedEmail: "" }))
    const cookie = `${SESSION_COOKIE}=${token}`
    expect((await quiet(b.authenticate(cfRequest("", cookie)))).identity).toBeUndefined()
    expect(b.direct()).toBe(false)
    expect(b.cloudflareLogout()).toBe("/cdn-cgi/access/logout")
    const out = await quiet(b.logout({ ...cfRequest("", cookie), method: "POST", url: "/app/logout" }))
    expect([out.status, out.headers.getSetCookie()]).toEqual([204, []])
    expect(await count(b.store, `SELECT count(*) FROM auth_browser_sessions`)).toBe(1)
  })

  test("a policy decides by the verified address", async () => {
    const { b, f } = await fixture()
    await run(
      applyPolicy(b.store, {
        roles: [{ name: "admin", description: "Admin", permissions: ["access:manage"] }],
        bindings: [binding({ kind: "email", role: "admin", email: "owner@example.com", issuer: ISSUER })],
        defaultRole: undefined
      })
    )
    const { identity } = await quiet(b.authenticate(cfRequest(f.sign(claims()))))
    expect((await quiet(b.authorize(identity!))).permissions).toEqual(["access:manage"])
    const other = await quiet(
      b.authenticate(cfRequest(f.sign(claims({ sub: "user-2", email: "someone@example.com" }))))
    )
    expect(other.identity).toBeDefined()
    expect((await quiet(b.authorize(other.identity!))).permissions).toEqual([])
  })
})
