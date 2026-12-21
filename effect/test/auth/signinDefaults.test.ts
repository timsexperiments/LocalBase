// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/auth/signin_defaults_test.go. */
import { describe, expect, test } from "bun:test"
import { type BrowserAccess, DEFAULT_BROWSER_PERMISSIONS, registration } from "../../src/auth/access.ts"
import { PERMISSIONS } from "../../src/auth/auth.ts"
import { Browser, LOGIN_STATE_COOKIE, SESSION_COOKIE } from "../../src/auth/browser.ts"
import { openSignIn } from "../../src/auth/issuers.ts"
import { binding, normalizePolicy, type Policy, starterPolicy } from "../../src/auth/policy.ts"
import { applyPolicy } from "../../src/auth/policyStore.ts"
import { noAccessPage } from "../../src/auth/respond.ts"
import { createSession, inviteUser, signedIn } from "../../src/auth/users.ts"
import type { Store } from "../../src/store/handle.ts"
import { run, tempDir } from "../store/helpers.ts"
import { capture, count, quiet, setup, sqlExec, TEST_ORIGIN, testStore } from "./helpers.ts"
import { cookieNamed, directConfig, FakeIdP, get, login } from "./idp.ts"

setup()

/** A Browser whose provider vouches for claims, with these provider-wide permissions. */
const signInFixture = (st: Store, perms: Array<string>, claims: Record<string, unknown>) => {
  const f = new FakeIdP()
  f.claims = claims
  const b = new Browser(st, tempDir(), { ...directConfig(f.registration()), permissions: perms }, f.fetch)
  return { f, b }
}

const sessions = (st: Store) => count(st, `SELECT COUNT(*) FROM auth_browser_sessions`)

describe("sign-in defaults", () => {
  test("no session for a sign-in with no permissions", async () => {
    const st = await testStore()
    const { f, b } = signInFixture(st, [], { email: "stranger@example.org", sub: "s1", email_verified: true })
    await run(
      applyPolicy(st, {
        roles: [{ name: "owner", description: "", permissions: [...PERMISSIONS] }],
        bindings: [binding({ kind: "email", role: "owner", email: "owner@example.org", issuer: f.url })],
        defaultRole: undefined
      })
    )
    const log = capture()
    const resp = await login(b, f, undefined, log.runner)
    expect(cookieNamed(resp, SESSION_COOKIE)).toBeUndefined()
    expect(await sessions(st)).toBe(0)
    const body = await resp.text()
    expect(resp.status).toBe(403)
    expect(body).toContain("no access")
    expect(body).toContain("local-base access users invite --email stranger@example.org --roles")
    expect(body).toContain("You signed in as stranger@example.org")
    expect(body).not.toContain("policy starter")
    expect(cookieNamed(resp, LOGIN_STATE_COOKIE)?.maxAge).toBe(0)
    expect(log.text()).toContain(`"event":"auth.signin-denied"`)
    expect(log.text()).not.toContain("stranger@example.org")
  })

  test("the denied page escapes the address", async () => {
    const { f, b } = signInFixture(await testStore(), [], {
      email: `"<i>x</i>"@example.org`,
      sub: "s1",
      email_verified: true
    })
    expect(await (await login(b, f)).text()).not.toContain("<i>")
    const two = signInFixture(await testStore(), [], { email: undefined, email_verified: undefined, sub: "s2" })
    const resp = await login(two.b, two.f)
    expect(resp.status).toBe(403)
    expect(await resp.text()).toContain("local-base access policy starter --email")
  })

  test("the denied page escapes what it quotes", () => {
    for (const hasPolicy of [false, true]) {
      const page = noAccessPage(`"<i>x</i>"@example.org`, `https://example.org/<b>`, hasPolicy)
      for (const markup of ["<i>", "</i>", "<b>"]) expect(page).not.toContain(markup)
      expect(page).toContain("&lt;i&gt;")
      expect(page).toContain("&lt;b&gt;")
    }
  })

  test("the denied page names the provider when there are several", async () => {
    const st = await testStore()
    const f = new FakeIdP()
    const other = registration({
      kind: "oidc",
      id: "other",
      name: "Other",
      issuer: "https://other.example.org",
      clientId: "c",
      clientAuthentication: { kind: "none", clientSecret: "" }
    })
    const b = new Browser(st, tempDir(), { ...directConfig(f.registration(), other), permissions: [] }, f.fetch)
    const resp = await quiet(
      b.establish({ issuer: f.url, subject: "o", verifiedEmail: "owner@example.org" }, "browser:o")
    )
    expect(resp.status).toBe(403)
    expect(await resp.text()).toContain("--email owner@example.org --issuer " + f.url)
  })

  test("the owner's first sign-in with a binding", async () => {
    const st = await testStore()
    const { f, b } = signInFixture(st, [], { email: "owner@example.org", sub: "owner", email_verified: true })
    await run(applyPolicy(st, starterPolicy("owner@example.org", f.url)))
    const log = capture()
    const resp = await login(b, f, undefined, log.runner)
    const session = cookieNamed(resp, SESSION_COOKIE)
    expect([resp.status, session !== undefined]).toEqual([303, true])
    const { identity, owner } = await quiet(b.authenticate(get("/app/session", session)))
    const d = await quiet(b.authorize(identity!))
    expect([d.permissions.length, d.matchedRoles]).toEqual([PERMISSIONS.length, ["admin"]])
    for (const want of [`"event":"auth.signin"`, `"actor_id":"${owner}"`, `"roles":"admin"`])
      expect(log.text()).toContain(want)
    expect(log.text()).not.toContain("owner@example.org")
  })

  test("the owner's first sign-in with nothing set up", async () => {
    const st = await testStore()
    const { f, b } = signInFixture(st, [], { email: "owner@example.org", sub: "owner", email_verified: true })
    const resp = await login(b, f)
    expect(cookieNamed(resp, SESSION_COOKIE)).toBeUndefined()
    const body = await resp.text()
    expect(body).toContain("local-base access policy starter --email owner@example.org")
    expect(body.includes("users invite") || body.includes("--issuer")).toBe(false)
    await run(applyPolicy(st, starterPolicy("owner@example.org", f.url)))
    const session = cookieNamed(await login(b, f), SESSION_COOKIE)
    expect(session).toBeDefined()
    const { identity } = await quiet(b.authenticate(get("/app/session", session)))
    expect((await quiet(b.authorize(identity!))).permissions.length).toBe(PERMISSIONS.length)
  })

  test("provider-wide permissions set on purpose still work", async () => {
    const { f, b } = signInFixture(await testStore(), ["inference:chat"], {
      email: "anyone@example.org",
      sub: "a",
      email_verified: true
    })
    expect(cookieNamed(await login(b, f), SESSION_COOKIE)).toBeDefined()
  })

  test("an invited person's first sign-in", async () => {
    const st = await testStore()
    const { f, b } = signInFixture(st, [], { email: "friend@example.org", sub: "f", email_verified: true })
    await run(
      applyPolicy(st, {
        roles: [
          { name: "boss", description: "", permissions: ["access:manage"] },
          { name: "chat", description: "", permissions: ["inference:chat"] }
        ],
        bindings: [binding({ kind: "subject", role: "boss", issuer: f.url, subject: "boss" })],
        defaultRole: undefined
      })
    )
    await run(inviteUser(st, "friend@example.org", ["chat"], f.url))
    expect(cookieNamed(await login(b, f), SESSION_COOKIE)).toBeDefined()
  })

  test("new install defaults", () => {
    expect(DEFAULT_BROWSER_PERMISSIONS).toEqual([])
    const p = starterPolicy("Owner@Example.org", "https://idp.example.org")
    expect(normalizePolicy(p)).toBeUndefined()
    expect(p.defaultRole).toBeUndefined()
    expect(p.bindings.map((x) => [x.email, x.issuer, x.role])).toEqual([
      ["owner@example.org", "https://idp.example.org", "admin"]
    ])
    expect(p.roles.find((r) => r.name === "admin")?.permissions.length).toBe(PERMISSIONS.length)
    expect(p.roles.map((r) => r.name)).toContain("member")
  })

  test("openSignIn", () => {
    const oidc = (...names: ReadonlyArray<string>): BrowserAccess => ({
      origin: TEST_ORIGIN,
      permissions: [],
      provider: {
        kind: "direct",
        teamDomain: "",
        audience: "",
        registrations: names.map((n) =>
          registration({
            kind: "oidc",
            id: n.toLowerCase(),
            name: n,
            issuer: `https://${n.toLowerCase()}.example.org`,
            clientId: "c",
            clientAuthentication: { kind: "none", clientSecret: "" }
          })
        )
      }
    })
    const chatRole = { name: "chat", description: "", permissions: ["inference:chat"] }
    const withDefault: Policy = { roles: [chatRole], bindings: [], defaultRole: "chat" }
    const noDefault: Policy = { roles: [chatRole], bindings: [], defaultRole: undefined }
    const cases: Array<[string, BrowserAccess | undefined, Policy | undefined, Array<string>, string]> = [
      ["no provider", undefined, withDefault, [], ""],
      [
        "a default role",
        oidc("Google"),
        withDefault,
        [],
        "Anyone who can sign in through Google gets: inference:chat."
      ],
      [
        "two providers",
        oidc("Google", "Okta"),
        withDefault,
        [],
        "Anyone who can sign in through Google or Okta gets: inference:chat."
      ],
      ["a policy with no default", oidc("Google"), noDefault, ["models:manage"], ""],
      [
        "no policy, permissions set",
        oidc("Google"),
        undefined,
        ["inference:chat", "models:read"],
        "Anyone who can sign in through Google gets: inference:chat, models:read."
      ],
      ["no policy, none set", oidc("Google"), undefined, [], ""],
      [
        "a default role with nothing in it",
        oidc("Google"),
        { roles: [{ name: "chat", description: "", permissions: [] }], bindings: [], defaultRole: "chat" },
        [],
        ""
      ],
      [
        "Cloudflare Access",
        {
          provider: {
            kind: "cloudflare-access",
            teamDomain: "t.cloudflareaccess.com",
            audience: "a",
            registrations: []
          },
          origin: TEST_ORIGIN,
          permissions: []
        },
        withDefault,
        [],
        "Anyone who can sign in through Cloudflare Access gets: inference:chat."
      ],
      [
        "a provider that can't sign in",
        {
          provider: {
            kind: "direct",
            teamDomain: "",
            audience: "",
            registrations: [registration({ kind: "github-oauth", id: "gh", name: "GitHub" })]
          },
          origin: TEST_ORIGIN,
          permissions: []
        },
        withDefault,
        [],
        ""
      ]
    ]
    for (const [name, cfg, policy, perms, want] of cases)
      expect([name, openSignIn(cfg === undefined ? undefined : { ...cfg, permissions: perms }, policy)]).toEqual([
        name,
        want
      ])
    const magic: BrowserAccess = {
      origin: TEST_ORIGIN,
      permissions: ["inference:chat"],
      provider: {
        kind: "direct",
        teamDomain: "",
        audience: "",
        registrations: [registration({ kind: "magic-link", id: "email", name: "Email" })]
      }
    }
    expect(openSignIn(magic, undefined)).toContain("through Email gets")
  })

  test("who has signed in", async () => {
    const st = await testStore()
    const id = (sub: string, email: string) => ({
      issuer: "https://idp.example.org",
      subject: sub,
      verifiedEmail: email
    })
    for (const [owner, who] of [
      ["browser:a", id("a", "a@example.org")],
      ["browser:b", id("b", "")],
      ["browser:a", id("a", "a@example.org")]
    ] as const)
      await run(createSession(st, owner, who))
    await sqlExec(st, `UPDATE auth_browser_sessions SET last_seen_at = 5000 WHERE owner_id = 'browser:b'`)
    const got = await run(signedIn(st))
    expect(got.map((s) => [s.email, s.issuer])).toEqual([
      ["a@example.org", "https://idp.example.org"],
      ["", "https://idp.example.org"]
    ])
    expect(got[0]?.lastSeen).not.toBe("")
    await sqlExec(st, `UPDATE auth_browser_sessions SET idle_expires_at = 1 WHERE owner_id = 'browser:a'`)
    expect((await run(signedIn(st))).length).toBe(1)
  })
})
