// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/auth/browser_test.go, and the browser sign-in of issuers_test.go. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { registration } from "../../src/auth/access.ts"
import { PERMISSIONS } from "../../src/auth/auth.ts"
import { browserOwnerId, MAGIC_CALLBACK_PATH, MAGIC_REQUEST_PATH, SESSION_COOKIE } from "../../src/auth/browser.ts"
import { magicIssuer } from "../../src/auth/issuers.ts"
import { loopbackHost } from "../../src/auth/loopback.ts"
import { binding } from "../../src/auth/policy.ts"
import { applyPolicy } from "../../src/auth/policyStore.ts"
import { inviteUser, listUsers, setUserStatus } from "../../src/auth/users.ts"
import { run } from "../store/helpers.ts"
import { attempt, quiet, setup, TEST_ORIGIN, testStore } from "./helpers.ts"
import { browserFor, cookieNamed, FakeIdP, form, get, login, request, signIn } from "./idp.ts"

setup()

describe("OIDC sign-in", () => {
  test("signs in, signs out, and refuses what doesn't check out", async () => {
    const st = await testStore()
    const f = new FakeIdP()
    const b = browserFor(st, f.fetch, f.registration())
    const resp = await login(b, f)
    const session = cookieNamed(resp, SESSION_COOKIE)
    expect([resp.status, resp.headers.get("Location")]).toEqual([303, TEST_ORIGIN + "/app"])
    expect(session?.value).toBeTruthy()
    const { identity, owner } = await quiet(b.authenticate(get("/app/session", session)))
    expect(identity).toEqual({ issuer: f.url, subject: "user-1", verifiedEmail: "Owner@Example.com" })
    expect(owner).toBe(browserOwnerId("oidc", f.url, "user-1"))
    expect((await quiet(b.authorize(identity!))).permissions).toEqual(["inference:chat", "models:read"])

    const out = await quiet(b.logout(get("/app/logout", session)))
    expect(out.status).toBe(204)
    expect((await quiet(b.authenticate(get("/app/session", session)))).identity).toBeUndefined()

    const failures: Record<string, Parameters<typeof login>[2]> = {
      "state cookie mismatch": (_q, s) => ({ name: s.name, value: "other" }),
      "no state cookie": () => ({ name: "x", value: "y" }),
      "provider error": (q, s) => (q.set("error", ["access_denied"]), s),
      "bad code": (q, s) => (q.set("code", ["bad"]), s)
    }
    for (const [name, mutate] of Object.entries(failures)) {
      const r = await login(b, f, mutate)
      expect([name, r.headers.get("Location"), cookieNamed(r, SESSION_COOKIE)]).toEqual([
        name,
        TEST_ORIGIN + "/app?signin=failed",
        undefined
      ])
    }
    const claimFailures: Record<string, Record<string, unknown>> = {
      "wrong nonce": { nonce: "x" },
      "wrong audience": { aud: "other" },
      expired: { exp: Math.floor(Date.now() / 1000) - 60 },
      "wrong issuer": { iss: "https://evil.example.com" },
      "foreign azp": { aud: ["cid", "other"], azp: "other" },
      "no sub": { sub: undefined }
    }
    for (const [name, claims] of Object.entries(claimFailures)) {
      f.claims = claims
      const r = await login(b, f)
      expect([name, r.headers.get("Location"), cookieNamed(r, SESSION_COOKIE)]).toEqual([
        name,
        TEST_ORIGIN + "/app?signin=failed",
        undefined
      ])
    }
    f.claims = { email_verified: false }
    const unverified = await signIn(b, f)
    expect((await quiet(b.authenticate(get("/app/session", unverified)))).identity?.verifiedEmail).toBe("")
  })

  test("a new provider cannot claim a bound address", async () => {
    const st = await testStore()
    const f = new FakeIdP()
    f.claims = { email: "owner@example.com", sub: "someone-else" }
    const bind = (issuer: string) =>
      run(
        applyPolicy(st, {
          roles: [{ name: "owner", description: "", permissions: [...PERMISSIONS] }],
          bindings: [binding({ kind: "email", role: "owner", email: "owner@example.com", issuer })],
          defaultRole: undefined
        })
      )
    await bind("https://accounts.example.com")
    const b = browserFor(st, f.fetch, { ...f.registration("other"), name: "Other" })
    expect(cookieNamed(await login(b, f), SESSION_COOKIE)).toBeUndefined()
    const d = await quiet(b.authorize({ issuer: f.url, subject: "someone-else", verifiedEmail: "owner@example.com" }))
    expect([d.permissions, d.matchedRoles]).toEqual([[], []])
    await bind(f.url)
    const session = await signIn(b, f)
    expect(session).toBeDefined()
    const { identity } = await quiet(b.authenticate(get("/app/session", session)))
    expect((await quiet(b.authorize(identity!))).permissions.length).toBe(PERMISSIONS.length)
  })
})

describe("magic-link sign-in", () => {
  test("a link goes to who is invited, once, and signs them in", async () => {
    const st = await testStore()
    const b = browserFor(st, fetch, registration({ kind: "magic-link", id: "email", name: "Email" }))
    const magic = magicIssuer(TEST_ORIGIN)
    expect((await attempt(inviteUser(st, "friend@example.com", [], magic))).ok).toBe(false)
    expect(
      (
        await attempt(
          applyPolicy(st, {
            roles: [{ name: "chat", description: "Chat", permissions: ["inference:chat"] }],
            bindings: [],
            defaultRole: ""
          })
        )
      ).ok
    ).toBe(false)
    await run(
      applyPolicy(st, {
        roles: [
          { name: "chat", description: "Chat", permissions: ["inference:chat"] },
          { name: "admin", description: "Admin", permissions: ["access:manage"] }
        ],
        bindings: [binding({ kind: "subject", role: "admin", issuer: "https://id.example.com", subject: "owner" })],
        defaultRole: undefined
      })
    )
    await run(inviteUser(st, "Friend@Example.com", ["chat"], magic))

    const ask = async (email: string, headers: Record<string, string> = {}) => {
      const links: Array<string> = []
      const resp = await run(
        b.requestMagicLink(form(MAGIC_REQUEST_PATH + "?provider=email", { email }, headers), (_to, link) =>
          Effect.sync(() => void links.push(link))
        )
      )
      expect(resp.status).toBe(200)
      expect(await resp.text()).toContain("Check your email")
      await quiet(b.awaitMagicWork())
      return links[0]
    }
    expect(await ask("stranger@example.com")).toBeUndefined()
    expect(await ask("friend@example.com", { Origin: "https://evil.example.com" })).toBeUndefined()
    const link = await ask("FRIEND@example.com")
    expect(link?.startsWith(TEST_ORIGIN + MAGIC_CALLBACK_PATH + "#")).toBe(true)
    expect(await ask("friend@example.com")).toBeUndefined()
    const token = link!.slice(link!.indexOf("#") + 1)
    expect(token.length).toBe(43)
    const redeem = (t: string) => quiet(b.completeMagicLink(form(MAGIC_CALLBACK_PATH, { token: t })))
    const resp = await redeem(token)
    const session = cookieNamed(resp, SESSION_COOKIE)
    expect(resp.headers.get("Location")).toBe(TEST_ORIGIN + "/app")
    expect(session).toBeDefined()
    expect(cookieNamed(await redeem(token), SESSION_COOKIE)).toBeUndefined()
    const { identity } = await quiet(b.authenticate(get("/app/session", session)))
    expect([identity?.verifiedEmail, identity?.issuer]).toEqual(["friend@example.com", magic])
    const d = await quiet(b.authorize(identity!))
    expect([d.matchedRoles, d.permissions]).toEqual([["chat"], ["inference:chat"]])
    const users = await run(listUsers(st))
    expect(users.map((u) => u.status)).toEqual(["active"])
    await run(setUserStatus(st, "friend@example.com", "disabled"))
    expect((await quiet(b.authorize(identity!))).permissions).toEqual([])
  })
})

describe("request rules", () => {
  test("sameOrigin", async () => {
    const b = browserFor(await testStore(), fetch, registration({ kind: "magic-link", id: "email", name: "Email" }))
    const mk = (method: string, host: string, headers: Record<string, string> = {}) => ({
      ...request(method, "/app/api/v1/models", headers),
      host
    })
    const ui = { "X-Localbase-Ui": "1" }
    const cases: Array<[ReturnType<typeof mk>, boolean]> = [
      [mk("GET", "lb.example.com", ui), true],
      [mk("GET", "lb.example.com"), false],
      [mk("GET", "other.example.com", ui), false],
      [mk("POST", "lb.example.com", ui), false],
      [mk("POST", "lb.example.com", { ...ui, Origin: TEST_ORIGIN }), true],
      [mk("POST", "lb.example.com", { ...ui, Origin: "https://evil.example.com" }), false],
      [mk("GET", "lb.example.com", { ...ui, "Sec-Fetch-Site": "cross-site" }), false]
    ]
    cases.forEach(([r, want], i) => expect([i, b.sameOrigin(r)]).toEqual([i, want]))
  })

  test("loopbackHost", () => {
    const cases: Record<string, boolean> = {
      "127.0.0.1": true,
      "127.0.0.1:2273": true,
      "127.9.9.9:1": true,
      localhost: true,
      "LOCALHOST:2273": true,
      "localhost.": true,
      "[::1]": true,
      "[::1]:2273": true,
      "::1": true,
      "": false,
      "evil.example": false,
      "evil.example:2273": false,
      "localhost.evil.example": false,
      "127.0.0.1.evil.example": false,
      "foo.localhost": false,
      "0.0.0.0": false,
      "192.168.1.9:2273": false,
      "[::]:2273": false
    }
    for (const [host, want] of Object.entries(cases)) expect([host, loopbackHost(host)]).toEqual([host, want])
  })
})
