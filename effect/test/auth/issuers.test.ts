// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/auth/issuers_test.go, all but the browser sign-in in TestNewProviderCannotClaimABoundAddress. */
import { describe, expect, test } from "bun:test"
import { type BrowserAccess, registration } from "../../src/auth/access.ts"
import { PERMISSIONS } from "../../src/auth/auth.ts"
import { type Identity, resolvePolicy } from "../../src/auth/decision.ts"
import { Guard, guardUser, loadGuard } from "../../src/auth/guard.ts"
import {
  adoptBindingIssuer,
  adoptBindingIssuers,
  bindIssuers,
  countUnbound,
  inviteIssuer,
  issuersOf,
  magicIssuer,
  unboundNotice,
  unboundTotal
} from "../../src/auth/issuers.ts"
import { AccessError, binding, normalizePolicy, type Policy, type Role, revision } from "../../src/auth/policy.ts"
import { applyPolicy, clearPolicy, loadPolicy } from "../../src/auth/policyStore.ts"
import {
  consumeMagicLink,
  inviteUser,
  issueMagicLink,
  listUsers,
  removeUser,
  setUserStatus
} from "../../src/auth/users.ts"
import type { Store } from "../../src/store/handle.ts"
import { run } from "../store/helpers.ts"
import { attempt, count, setup, sqlExec, TEST_ORIGIN, testStore } from "./helpers.ts"

setup()

const issuerA = "https://a.example.com"
const issuerB = "https://b.example.com"
const ALL = [...PERMISSIONS]

const direct = (...issuers: ReadonlyArray<string>): BrowserAccess => ({
  origin: TEST_ORIGIN,
  permissions: [],
  provider: {
    kind: "direct",
    teamDomain: "",
    audience: "",
    registrations: issuers.map((issuer, i) =>
      registration({
        kind: "oidc",
        id: "p" + String.fromCharCode(97 + i),
        name: "P",
        issuer,
        clientId: "cid",
        clientAuthentication: { kind: "none", clientSecret: "" }
      })
    )
  }
})

const decision = async (st: Store, id: Identity, claim: boolean): Promise<Array<string>> =>
  (await run(resolvePolicy(st, id, claim)))?.permissions ?? []

const role = (name: string, permissions: Array<string>): Role => ({ name, description: "", permissions })
const policy = (roles: Array<Role>, bindings: Policy["bindings"], defaultRole?: string): Policy => ({
  roles,
  bindings,
  defaultRole
})
const ident = (issuer: string, subject: string, verifiedEmail = ""): Identity => ({ issuer, subject, verifiedEmail })

describe("issuers", () => {
  test("the issuers of a configuration", () => {
    expect(issuersOf(undefined)).toEqual([])
    expect(
      issuersOf({
        provider: {
          kind: "cloudflare-access",
          teamDomain: "team.cloudflareaccess.com",
          audience: "aud",
          registrations: []
        },
        origin: TEST_ORIGIN,
        permissions: []
      })
    ).toEqual(["https://team.cloudflareaccess.com"])
    const mixed = direct(issuerB, issuerA, issuerA)
    mixed.provider.registrations.push(
      registration({ kind: "magic-link", id: "email", name: "Email" }),
      registration({ kind: "github-oauth", id: "gh", name: "GitHub" })
    )
    expect(issuersOf(mixed)).toEqual([issuerA, issuerB, magicIssuer(TEST_ORIGIN)])
  })

  test("bindings match only their issuer", async () => {
    const st = await testStore()
    await run(
      applyPolicy(
        st,
        policy(
          [role("a", ["access:manage"]), role("b", ["inference:chat"]), role("c", ["models:read"])],
          [
            binding({ kind: "email", role: "a", email: "x@example.com", issuer: issuerA }),
            binding({ kind: "email-domain", role: "b", domain: "example.com", issuer: issuerA }),
            binding({ kind: "email", role: "c", email: "both@example.org", issuer: issuerA }),
            binding({ kind: "email", role: "c", email: "both@example.org", issuer: issuerB }),
            binding({ kind: "email", role: "c", email: "nobody@example.org" })
          ]
        )
      )
    )
    const cases: Array<[string, Identity, string]> = [
      ["email and domain, the right provider", ident(issuerA, "s", "x@example.com"), "inference:chat,access:manage"],
      ["email and domain, another provider", ident(issuerB, "s", "x@example.com"), ""],
      ["domain only, the right provider", ident(issuerA, "t", "y@example.com"), "inference:chat"],
      ["domain only, another provider", ident(issuerB, "t", "y@example.com"), ""],
      ["two providers trusted, the first", ident(issuerA, "u", "both@example.org"), "models:read"],
      ["two providers trusted, the second", ident(issuerB, "u", "both@example.org"), "models:read"],
      ["no provider named", ident(issuerA, "v", "nobody@example.org"), ""]
    ]
    for (const [name, id, want] of cases)
      expect([name, (await decision(st, id, false)).join(",")]).toEqual([name, want])
    const p = await run(loadPolicy(st.sql))
    expect(p?.bindings.length).toBe(5)
    const rev = revision(p)
    await run(applyPolicy(st, p!))
    expect(revision(await run(loadPolicy(st.sql)))).toBe(rev!)
    await run(clearPolicy(st))
    expect(await count(st, `SELECT COUNT(*) FROM go_binding_issuers`)).toBe(0)
  })

  test("a binding's issuer must be well formed", () => {
    for (const issuer of [
      "http://a.example.com",
      "not a url",
      "https://a.example.com?x=1",
      "https://a.example.com#x",
      "https://" + "a".repeat(2100)
    ]) {
      const p = policy(
        [role("a", ["access:manage"])],
        [binding({ kind: "email", role: "a", email: "x@example.com", issuer })]
      )
      expect([issuer, normalizePolicy(p) !== undefined]).toEqual([issuer, true])
      const d = policy(
        [role("a", ["access:manage"])],
        [binding({ kind: "email-domain", role: "a", domain: "example.com", issuer })]
      )
      expect([issuer, normalizePolicy(d) !== undefined]).toEqual([issuer, true])
    }
  })

  test("an invitation is claimed only by its issuer", async () => {
    const st = await testStore()
    await run(
      applyPolicy(
        st,
        policy(
          [role("boss", ["access:manage"]), role("chat", ["inference:chat"])],
          [binding({ kind: "subject", role: "boss", issuer: issuerA, subject: "boss" })]
        )
      )
    )
    await run(inviteUser(st, "friend@example.com", ["chat"], issuerA))
    const wrong = ident(issuerB, "impostor", "friend@example.com")
    expect(await decision(st, wrong, true)).toEqual([])
    expect(await count(st, `SELECT COUNT(*) FROM auth_identities`)).toBe(0)
    expect((await run(listUsers(st)))[0]?.status).toBe("pending")
    expect(await decision(st, ident(issuerA, "friend", "friend@example.com"), true)).toEqual(["inference:chat"])
    const after = (await run(listUsers(st)))[0]
    expect([after?.status, after?.issuer]).toEqual(["active", issuerA])
    expect(await decision(st, wrong, true)).toEqual([])
    await run(inviteUser(st, "unnamed@example.com", ["chat"], ""))
    expect(await decision(st, ident(issuerA, "u", "unnamed@example.com"), true)).toEqual([])
    await run(inviteUser(st, "again@example.com", ["chat"], issuerA))
    const names = () =>
      count(
        st,
        `SELECT COUNT(*) FROM go_invitation_issuers i JOIN auth_user_emails e ON e.user_id = i.user_id WHERE e.email = 'again@example.com'`
      )
    expect(await names()).toBe(1)
    await run(removeUser(st, "again@example.com"))
    expect(await names()).toBe(0)
    await run(inviteUser(st, "again@example.com", ["chat"], issuerB))
    expect((await decision(st, ident(issuerB, "a2", "again@example.com"), true)).length).toBe(1)
    expect(await decision(st, ident(issuerA, "a3", "again@example.com"), true)).toEqual([])
    await run(inviteUser(st, "rolled@example.com", ["chat"], issuerA))
    await sqlExec(
      st,
      `UPDATE auth_users SET status = 'removed' WHERE id = (SELECT user_id FROM auth_user_emails WHERE email = 'rolled@example.com')`
    )
    expect((await run(inviteUser(st, "rolled@example.com", ["chat"], issuerB))).issuer).toBe(issuerB)
  })

  test("removed people are not waiting", async () => {
    const st = await testStore()
    await run(
      applyPolicy(
        st,
        policy(
          [role("boss", ["access:manage"])],
          [binding({ kind: "subject", role: "boss", issuer: issuerA, subject: "boss" })]
        )
      )
    )
    await run(inviteUser(st, "gone@example.com", ["boss"], ""))
    expect((await run(countUnbound(st.sql))).invitations).toBe(1)
    await run(removeUser(st, "gone@example.com"))
    expect(unboundTotal(await run(countUnbound(st.sql)))).toBe(0)
    expect(await run(adoptBindingIssuers(st, direct(issuerA)))).toBe(0)
  })

  test("a refused address stays out through any provider", async () => {
    const st = await testStore()
    await run(
      applyPolicy(
        st,
        policy(
          [role("boss", ["access:manage"]), role("chat", ["inference:chat"])],
          [
            binding({ kind: "email", role: "boss", email: "gone@example.com", issuer: issuerA }),
            binding({ kind: "email", role: "boss", email: "off@example.com", issuer: issuerA })
          ],
          "chat"
        )
      )
    )
    for (const email of ["gone@example.com", "off@example.com"]) await run(inviteUser(st, email, ["chat"], issuerA))
    await run(removeUser(st, "gone@example.com"))
    await run(setUserStatus(st, "off@example.com", "disabled"))
    for (const email of ["gone@example.com", "off@example.com"])
      for (const issuer of [issuerA, issuerB])
        for (const claim of [false, true])
          expect([email, issuer, claim, await decision(st, ident(issuer, "s-" + email, email), claim)]).toEqual([
            email,
            issuer,
            claim,
            []
          ])
    expect(await decision(st, ident(issuerB, "new", "new@example.com"), true)).toEqual(["inference:chat"])
  })

  test("a magic link only for its own people", async () => {
    const st = await testStore()
    const magic = magicIssuer(TEST_ORIGIN)
    await run(
      applyPolicy(
        st,
        policy(
          [role("boss", ["access:manage"]), role("chat", ["inference:chat"])],
          [binding({ kind: "subject", role: "boss", issuer: issuerA, subject: "boss" })]
        )
      )
    )
    await run(inviteUser(st, "mine@example.com", ["chat"], magic))
    await run(inviteUser(st, "theirs@example.com", ["chat"], issuerA))
    expect((await run(issueMagicLink(st, "theirs@example.com", magic))).token).toBe("")
    const { token } = await run(issueMagicLink(st, "mine@example.com", magic))
    expect(token).not.toBe("")
    const id = await run(consumeMagicLink(st, token, magic))
    expect(id).toBeDefined()
    expect(await decision(st, id!, true)).toEqual(["inference:chat"])
    await sqlExec(st, `DELETE FROM go_invitation_issuers`)
    expect((await run(issueMagicLink(st, "mine@example.com", magic))).token).not.toBe("")
  })

  test("bindIssuers never guesses", () => {
    const fresh = () =>
      policy(
        [role("a", ["access:manage"])],
        [
          binding({ kind: "email", role: "a", email: "me@example.com" }),
          binding({ kind: "subject", role: "a", issuer: "https://elsewhere.example.com", subject: "s" }),
          binding({ kind: "email", role: "a", email: "named@example.com", issuer: issuerB })
        ]
      )
    let p = fresh()
    expect(bindIssuers(p, [issuerA], undefined)).toBeUndefined()
    expect(p.bindings.map((b) => b.issuer)).toEqual([issuerA, "https://elsewhere.example.com", issuerB])
    p = fresh()
    const err = bindIssuers(p, [issuerA, issuerB], undefined)
    expect(err?.code).toBe("issuer-required")
    for (const want of [issuerA, issuerB, "me@example.com"]) expect(err?.message).toContain(want)
    p = fresh()
    const me = ident(issuerB, "me", "ME@example.com")
    expect(bindIssuers(p, [issuerA, issuerB], me)).toBeUndefined()
    expect(p.bindings[0]?.issuer).toBe(issuerB)
    p = fresh()
    expect(bindIssuers(p, [issuerA, "https://c.example.com"], me)).toBeDefined()
    p = fresh()
    p.bindings[0]!.email = "other@example.com"
    expect(bindIssuers(p, [issuerA, issuerB], me)).toBeDefined()
    p = fresh()
    expect(bindIssuers(p, [], undefined)).toBeUndefined()
    expect(p.bindings[0]?.issuer).toBe("")
  })

  test("inviteIssuer rules", () => {
    const cases: Array<[string, string, Array<string>, string, string]> = [
      ["named and configured", issuerB, [issuerA, issuerB], issuerB, ""],
      ["named, not configured", "https://c.example.com", [issuerA, issuerB], "", "issuer-unknown"],
      ["not named, one provider", "", [issuerA], issuerA, ""],
      ["not named, several", "", [issuerA, issuerB], "", "issuer-required"],
      ["no provider", "", [], "", ""],
      ["named, no provider", issuerA, [], issuerA, ""]
    ]
    for (const [name, named, issuers, want, refused] of cases) {
      const got = inviteIssuer(named, "x@example.com", issuers, undefined)
      expect([name, got instanceof AccessError ? "refused " + got.code : got]).toEqual([
        name,
        refused !== "" ? "refused " + refused : want
      ])
    }
  })
})

/** What a version that didn't know about providers leaves behind. */
const oldRows = async (st: Store) => {
  await run(
    applyPolicy(
      st,
      policy(
        [role("owner", ALL), role("chat", ["inference:chat"])],
        [
          binding({ kind: "email", role: "owner", email: "owner@example.com" }),
          binding({ kind: "email-domain", role: "chat", domain: "example.com" })
        ]
      )
    )
  )
  await run(inviteUser(st, "pending@example.com", ["chat"], ""))
}

describe("upgrades", () => {
  test("with one provider the owner stays signed in", async () => {
    const st = await testStore()
    await oldRows(st)
    const google = "https://accounts.google.com"
    const owner = ident(google, "owner", "owner@example.com")
    expect(await decision(st, owner, false)).toEqual([])
    expect(await run(adoptBindingIssuers(st, direct(google)))).toBe(3)
    expect((await decision(st, owner, false)).length).toBe(ALL.length)
    expect(await decision(st, ident("https://other.example.com", "x", "owner@example.com"), false)).toEqual([])
    expect((await run(listUsers(st)))[0]?.issuer).toBe(google)
    expect(await run(adoptBindingIssuers(st, direct(google)))).toBe(0)
    expect(await run(adoptBindingIssuers(st, direct(google, issuerA)))).toBe(0)
    expect(await decision(st, ident(issuerA, "x", "owner@example.com"), false)).toEqual([])
  })

  test("with several providers it does not guess", async () => {
    const st = await testStore()
    await oldRows(st)
    const cfg = direct(issuerA, issuerB)
    expect(await run(adoptBindingIssuers(st, cfg))).toBe(0)
    expect(
      await count(st, `SELECT (SELECT COUNT(*) FROM go_binding_issuers) + (SELECT COUNT(*) FROM go_invitation_issuers)`)
    ).toBe(0)
    for (const issuer of [issuerA, issuerB]) {
      expect(await decision(st, ident(issuer, "o", "owner@example.com"), true)).toEqual([])
      expect(await decision(st, ident(issuer, "d", "x@example.com"), true)).toEqual([])
      expect(await decision(st, ident(issuer, "p", "pending@example.com"), true)).toEqual([])
    }
    const left = await run(countUnbound(st.sql))
    expect(left).toEqual({ emails: 1, domains: 1, invitations: 1 })
    for (const want of [
      "3 bindings and invitations",
      "local-base access bindings adopt --issuer <issuer>",
      "grant nothing"
    ])
      expect(unboundNotice(left)).toContain(want)
    expect((await attempt(adoptBindingIssuer(st, cfg, "https://c.example.com"))).ok).toBe(false)
    expect(await run(adoptBindingIssuer(st, cfg, issuerB))).toBe(3)
    const after = await run(countUnbound(st.sql))
    expect([unboundTotal(after), unboundNotice(after)]).toEqual([0, ""])
    expect((await decision(st, ident(issuerB, "o", "owner@example.com"), false)).length).toBe(ALL.length)
    expect(await run(adoptBindingIssuers(st, cfg))).toBe(0)
  })

  test("with no provider it waits", async () => {
    const st = await testStore()
    await oldRows(st)
    expect(await run(adoptBindingIssuers(st, undefined))).toBe(0)
    expect(unboundTotal(await run(countUnbound(st.sql)))).toBe(3)
    const onlyOld: BrowserAccess = {
      origin: TEST_ORIGIN,
      permissions: [],
      provider: {
        kind: "direct",
        teamDomain: "",
        audience: "",
        registrations: [registration({ kind: "github-oauth", id: "gh", name: "GitHub" })]
      }
    }
    expect(await run(adoptBindingIssuers(st, onlyOld))).toBe(0)
  })

  test("people keep their provider", async () => {
    const st = await testStore()
    await run(
      applyPolicy(
        st,
        policy(
          [role("boss", ["access:manage"]), role("chat", ["inference:chat"])],
          [binding({ kind: "subject", role: "boss", issuer: issuerA, subject: "boss" })]
        )
      )
    )
    await run(inviteUser(st, "linked@example.com", ["chat"], issuerB))
    const linked = ident(issuerB, "linked", "linked@example.com")
    await decision(st, linked, true)
    await sqlExec(st, `DELETE FROM go_invitation_issuers`)
    expect(unboundTotal(await run(countUnbound(st.sql)))).toBe(0)
    expect(await run(adoptBindingIssuers(st, direct(issuerA, issuerB)))).toBe(1)
    expect((await run(listUsers(st)))[0]?.issuer).toBe(issuerB)
    expect(await decision(st, linked, true)).toEqual(["inference:chat"])
  })

  test("again after a rollback", async () => {
    const st = await testStore()
    await oldRows(st)
    const cfg = direct(issuerA)
    await run(adoptBindingIssuers(st, cfg))
    const rows = await run(st.sql.unsafe<{ id: string }>(`SELECT id FROM auth_roles WHERE name = 'owner'`))
    await sqlExec(
      st,
      `INSERT INTO auth_email_role_bindings (id, role_id, email) VALUES ('rolled', ?, 'later@example.com')`,
      rows[0]?.id
    )
    expect(await run(adoptBindingIssuers(st, cfg))).toBe(1)
    expect((await decision(st, ident(issuerA, "l", "later@example.com"), false)).length).toBe(ALL.length)
  })
})

describe("guard", () => {
  const manage = "access:manage"
  const identities: Record<string, Identity> = {
    "right provider, bound email": ident(issuerA, "1", "bound@example.com"),
    "other provider, bound email": ident(issuerB, "2", "bound@example.com"),
    "right provider, bound domain": ident(issuerA, "3", "x@domain.example"),
    "other provider, bound domain": ident(issuerB, "4", "x@domain.example"),
    "right provider, subject": ident(issuerA, "subject-bound"),
    "other provider, subject": ident(issuerB, "subject-bound"),
    "right provider, invited": ident(issuerA, "5", "invited@example.com"),
    "other provider, invited": ident(issuerB, "6", "invited@example.com"),
    "right provider, removed": ident(issuerA, "7", "removed@example.com"),
    "other provider, removed": ident(issuerB, "8", "removed@example.com"),
    "right provider, disabled": ident(issuerA, "9", "off@example.com"),
    "other provider, disabled": ident(issuerB, "10", "off@example.com"),
    stranger: ident(issuerA, "11", "stranger@example.org"),
    "stranger, no email": ident(issuerB, "12"),
    "provider not configured": ident("https://c.example.com", "13", "bound@example.com")
  }
  for (const [name, withDefault] of [
    ["no default role", undefined],
    ["a managing default role", "boss"]
  ] as const)
    test(`the guard agrees with sign-in: ${name}`, async () => {
      const st = await testStore()
      await run(
        applyPolicy(
          st,
          policy(
            [role("chat", ["inference:chat"]), role("boss", [manage])],
            [
              binding({ kind: "email", role: "boss", email: "bound@example.com", issuer: issuerA }),
              binding({ kind: "email-domain", role: "boss", domain: "domain.example", issuer: issuerA }),
              binding({ kind: "subject", role: "boss", issuer: issuerA, subject: "subject-bound" }),
              binding({ kind: "email", role: "boss", email: "removed@example.com", issuer: issuerA }),
              binding({ kind: "email", role: "boss", email: "off@example.com", issuer: issuerA })
            ],
            withDefault
          )
        )
      )
      for (const email of ["invited@example.com", "removed@example.com", "off@example.com"])
        await run(inviteUser(st, email, ["boss"], issuerA))
      await run(removeUser(st, "removed@example.com"))
      await run(setUserStatus(st, "off@example.com", "disabled"))
      const g = await run(loadGuard(st, direct(issuerA, issuerB)))
      for (const [who, id] of Object.entries(identities)) {
        let want = (await decision(st, id, true)).includes(manage)
        if (id.issuer === "https://c.example.com") want = false
        expect([who, g.canManage(id)]).toEqual([who, want])
      }
    })

  test("hasManager counts only who can sign in", () => {
    const boss = role("boss", ["access:manage"])
    const bound = (b: Parameters<typeof binding>[0]) => policy([boss], [binding(b)])
    const cases: Array<[string, Guard, boolean]> = [
      ["a key, no providers", new Guard(undefined, [], [], [], ["k"]), true],
      ["no provider, provider-wide", new Guard(undefined, [], ["access:manage"], []), false],
      ["a provider, provider-wide", new Guard(undefined, [], ["access:manage"], [issuerA]), true],
      [
        "binding on a configured provider",
        new Guard(bound({ kind: "email", role: "boss", email: "a@example.com", issuer: issuerA }), [], [], [issuerA]),
        true
      ],
      [
        "binding on a removed provider",
        new Guard(bound({ kind: "email", role: "boss", email: "a@example.com", issuer: issuerA }), [], [], [issuerB]),
        false
      ],
      [
        "binding with no provider",
        new Guard(bound({ kind: "email", role: "boss", email: "a@example.com" }), [], [], [issuerB]),
        false
      ],
      [
        "domain on a removed provider",
        new Guard(
          bound({ kind: "email-domain", role: "boss", domain: "example.com", issuer: issuerA }),
          [],
          [],
          [issuerB]
        ),
        false
      ],
      [
        "subject on a removed provider",
        new Guard(bound({ kind: "subject", role: "boss", issuer: issuerA, subject: "s" }), [], [], [issuerB]),
        false
      ],
      [
        "bound person removed",
        new Guard(
          bound({ kind: "email", role: "boss", email: "a@example.com", issuer: issuerA }),
          [guardUser({ email: "a@example.com", status: "removed" })],
          [],
          [issuerA]
        ),
        false
      ],
      [
        "person with a role, right provider",
        new Guard(
          policy([boss], []),
          [guardUser({ email: "a@example.com", status: "active", roles: ["boss"], issuer: issuerA })],
          [],
          [issuerA]
        ),
        true
      ],
      [
        "person with a role, removed provider",
        new Guard(
          policy([boss], []),
          [guardUser({ email: "a@example.com", status: "active", roles: ["boss"], issuer: issuerA })],
          [],
          [issuerB]
        ),
        false
      ],
      [
        "person linked through a configured provider",
        new Guard(
          policy([boss], []),
          [guardUser({ email: "a@example.com", status: "active", roles: ["boss"], identities: [[issuerB, "s"]] })],
          [],
          [issuerB]
        ),
        true
      ]
    ]
    for (const [name, g, want] of cases) expect([name, g.hasManager()]).toEqual([name, want])
  })
})
