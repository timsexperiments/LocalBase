// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Who a policy lets do what: bindings, invitations, the providers they trust, and the store behind them. */
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { PERMISSIONS } from "../../src/auth/auth.ts"
import type { Identity } from "../../src/auth/decision.ts"
import {
  adoptBindingIssuer,
  adoptBindingIssuers,
  bindIssuers,
  countUnbound,
  inviteIssuer,
  issuersOf,
  magicIssuer,
  unboundTotal
} from "../../src/auth/issuers.ts"
import {
  AccessError,
  clonePolicy,
  normalizePolicy,
  policyJSON,
  revision,
  starterPolicy
} from "../../src/auth/policy.ts"
import { applyPolicy, clearPolicy, loadPolicy } from "../../src/auth/policyStore.ts"
import { loadGuard } from "../../src/auth/guard.ts"
import { nameBindingIssuers } from "../../src/auth/start.ts"
import {
  inviteUser,
  listUsers,
  removeUser,
  replaceUserRoles,
  setUserStatus,
  userByEmail
} from "../../src/auth/users.ts"
import type { Store } from "../../src/store/handle.ts"
import { addToolServer } from "../../src/store/tools.ts"
import { createDatabase } from "../../src/store/store.ts"
import { close, open, run, tempDir } from "../store/helpers.ts"
import {
  attempt,
  byDomain,
  byEmail,
  bySubject,
  capture,
  chatAndBoss,
  cloudflare,
  count,
  direct,
  identity,
  ISSUER,
  magicReg,
  oidcReg,
  outcome,
  permissionsOf,
  policy,
  refuseWrites,
  role,
  setup,
  sqlExec,
  storeWith,
  TEST_ORIGIN,
  testStore
} from "./helpers.ts"

setup()

const A = "https://a.example.com"
const B = "https://b.example.com"
const C = "https://c.example.com"
const through = (...issuers: ReadonlyArray<string>) =>
  direct([], ...issuers.map((issuer) => oidcReg(issuer.slice(8, 9), issuer)))

describe("bindings", () => {
  test("match only through the provider they name, and survive being saved again", async () => {
    const st = await storeWith(
      policy(
        [role("a", "access:manage"), role("b", "inference:chat"), role("c", "models:read")],
        [
          byEmail("a", "x@example.com", A),
          byDomain("b", "example.com", A),
          byEmail("c", "both@example.org", A),
          byEmail("c", "both@example.org", B),
          byEmail("c", "nobody@example.org"),
          bySubject("c", A, "bound")
        ]
      )
    )
    const cases: Array<[Identity, Array<string>]> = [
      [identity(A, "s", "X@example.com"), ["inference:chat", "access:manage"]],
      [identity(B, "s", "x@example.com"), []],
      [identity(A, "t", "y@example.com"), ["inference:chat"]],
      [identity(B, "t", "y@example.com"), []],
      [identity(A, "u", "both@example.org"), ["models:read"]],
      [identity(B, "u", "both@example.org"), ["models:read"]],
      [identity(A, "v", "nobody@example.org"), []],
      [identity(A, "bound"), ["models:read"]],
      [identity(B, "bound"), []]
    ]
    for (const [id, want] of cases) expect([id, await permissionsOf(st, id, false)]).toEqual([id, want])
    const saved = (await run(loadPolicy(st.sql)))!
    await run(applyPolicy(st, saved))
    expect(policyJSON((await run(loadPolicy(st.sql)))!)).toBe(policyJSON(saved))
  })

  test.each(["http://a.example.com", "not a url", A + "?x=1", A + "#x", "https://" + "a".repeat(2100)])(
    "refuse the issuer %p",
    (issuer) => {
      for (const b of [byEmail("a", "x@example.com", issuer), byDomain("a", "example.com", issuer)])
        expect(normalizePolicy(policy([role("a", "access:manage")], [b]))).toBeDefined()
    }
  )

  test("a role that no longer exists grants nothing, and leaves a real one alone", async () => {
    const st = await storeWith(chatAndBoss(bySubject("chat", ISSUER, "someone")))
    const someone = identity(ISSUER, "someone", "someone@example.com")
    for (const statement of [
      `PRAGMA foreign_keys = OFF`,
      `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('ghost', 'access:manage'), ('ghost', 'keys:manage')`,
      `UPDATE auth_settings SET default_role_id = 'ghost' WHERE id = 'default'`,
      `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b', 'ghost', '${ISSUER}', 'someone')`,
      `INSERT INTO auth_email_role_bindings (id, role_id, email) VALUES ('b', 'ghost', 'someone@example.com')`,
      `INSERT INTO auth_domain_role_bindings (id, role_id, domain) VALUES ('b', 'ghost', 'example.com')`,
      `INSERT INTO binding_issuers (kind, role_id, value, issuer) VALUES ('email', 'ghost', 'someone@example.com', '${ISSUER}')`,
      `INSERT INTO binding_issuers (kind, role_id, value, issuer) VALUES ('email-domain', 'ghost', 'example.com', '${ISSUER}')`,
      `INSERT INTO auth_users (id, status, created_at, updated_at) VALUES ('u', 'active', 'x', 'x')`,
      `INSERT INTO auth_identities (id, user_id, issuer, subject, verified_email, created_at, last_seen_at) VALUES ('i', 'u', '${ISSUER}', 'someone', 'someone@example.com', 'x', 'x')`,
      `INSERT INTO auth_user_roles (user_id, role_id) VALUES ('u', 'ghost')`,
      `PRAGMA foreign_keys = ON`
    ])
      await sqlExec(st, statement)
    expect(await permissionsOf(st, someone, false)).toEqual(["inference:chat"])
    expect(await permissionsOf(st, identity(ISSUER, "anyone"), false)).toEqual([])
  })
})

describe("invitations", () => {
  test("are claimed at sign-in, only through the provider they name", async () => {
    const st = await storeWith(chatAndBoss())
    await run(inviteUser(st, "friend@example.com", ["chat"], A))
    const friend = identity(A, "friend", "friend@example.com")
    const impostor = identity(B, "impostor", "friend@example.com")
    const status = async () => (await run(userByEmail(st.sql, "friend@example.com"))).status
    expect(await permissionsOf(st, impostor)).toEqual([])
    expect(await permissionsOf(st, friend, false)).toEqual([])
    expect([await status(), await count(st, `SELECT COUNT(*) FROM auth_identities`)]).toEqual(["pending", 0])
    expect(await permissionsOf(st, friend)).toEqual(["inference:chat"])
    expect(await status()).toBe("active")
    expect(await permissionsOf(st, impostor)).toEqual([])
    await run(inviteUser(st, "unnamed@example.com", ["chat"], ""))
    expect(await permissionsOf(st, identity(A, "u", "unnamed@example.com"))).toEqual([])
  })

  test("a new invitation after removal trusts only its own provider", async () => {
    const st = await storeWith(chatAndBoss())
    const email = "again@example.com"
    await run(inviteUser(st, email, ["chat"], A))
    await run(removeUser(st, email))
    await run(inviteUser(st, email, ["chat"], B))
    expect(await permissionsOf(st, identity(A, "a", email))).toEqual([])
    expect(await permissionsOf(st, identity(B, "b", email))).toEqual(["inference:chat"])
  })

  test.each([
    [
      "disabled and enabled before",
      async (st: Store, email: string) => {
        await run(setUserStatus(st, email, "disabled"))
        await run(setUserStatus(st, email, "active"))
      }
    ],
    ["never disabled", async () => {}]
  ])("a new invitation has nothing of the removed person's (%s)", async (_, before) => {
    const st = await storeWith(chatAndBoss())
    const email = "again@example.com"
    const link = magicIssuer(TEST_ORIGIN)
    await run(inviteUser(st, email, ["chat"], link))
    const first = (await run(userByEmail(st.sql, email))).id
    const old = identity(link, first, email)
    await permissionsOf(st, old)
    await before(st, email)
    await run(removeUser(st, email))
    await run(inviteUser(st, email, ["boss"], link))
    const second = (await run(userByEmail(st.sql, email))).id
    // An email link's subject owns chats, files and usage, so it must be another.
    expect(second).not.toBe(first)
    for (const claim of [false, true]) expect(await permissionsOf(st, old, claim)).toEqual([])
    const g = await run(loadGuard(st, direct([], magicReg())))
    expect([g.canManage(old), g.canManage(identity(link, second, email))]).toEqual([false, true])
    expect(await permissionsOf(st, identity(link, second, email))).toEqual(["access:manage"])
    expect(await permissionsOf(st, old)).toEqual([])
  })

  test("an account linked to a removed person stays out, unless it claims the new invitation itself", async () => {
    const st = await storeWith({ ...chatAndBoss(), defaultRole: "chat" })
    const email = "again@example.com"
    await run(inviteUser(st, email, ["chat"], A))
    await permissionsOf(st, identity(A, "same", email))
    await run(removeUser(st, email))
    await run(inviteUser(st, email, ["boss"], A))
    // Their provider has given the account another address since.
    expect(await permissionsOf(st, identity(A, "same", "new@example.com"))).toEqual([])
    const g = await run(loadGuard(st, through(A)))
    expect(g.canManage(identity(A, "same", "new@example.com"))).toBe(false)
    expect(await permissionsOf(st, identity(A, "same", email))).toEqual(["inference:chat", "access:manage"])
    expect(await count(st, `SELECT COUNT(*) FROM auth_identities`)).toBe(1)
  })

  test("upgrading undoes what an older version's new invitation kept", async () => {
    const path = join(tempDir(), "local-base.db")
    createDatabase(path, 4)
    const db = new Database(path)
    const [t1, t2, t3] = [1, 2, 3].map((d) => `2026-01-0${d}T00:00:00.000Z`)
    const person = (id: string, status: string, updated: string, issuer: string) => {
      db.run(`INSERT INTO auth_users VALUES (?, ?, ?, ?)`, [id, status, t1!, updated])
      db.run(`INSERT INTO auth_user_emails VALUES (?, ?)`, [id, `${id}@example.com`])
      db.run(`INSERT INTO auth_user_roles VALUES (?, 'r')`, [id])
      db.run(`INSERT INTO invitation_issuers VALUES (?, ?)`, [id, issuer])
    }
    const linked = (user: string, issuer: string, subject: string, at: string) =>
      db.run(`INSERT INTO auth_identities VALUES (?, ?, ?, ?, ?, ?, ?)`, [
        subject,
        user,
        issuer,
        subject,
        `${user}@example.com`,
        at,
        at
      ])
    db.run(`INSERT INTO auth_roles VALUES ('r', 'chat', '', 'x', 'x')`)
    db.run(`INSERT INTO auth_role_permissions VALUES ('r', 'inference:chat')`)
    db.run(`INSERT INTO auth_settings VALUES ('default', 'r', 'x')`)
    // Invited again and not back yet; back through another provider; and through the same one with another account.
    person("waiting", "pending", t2!, B)
    linked("waiting", A, "waiting-old", t1!)
    person("moved", "active", t3!, B)
    linked("moved", A, "moved-old", t1!)
    linked("moved", B, "moved-new", t3!)
    person("switched", "active", t3!, A)
    linked("switched", A, "switched-old", t1!)
    linked("switched", A, "switched-new", t3!)
    // Someone whose roles changed since they signed in, and who has another address at their provider now.
    person("ordinary", "active", t3!, A)
    linked("ordinary", A, "ordinary", t1!)
    db.close()
    const st = await open(path)
    try {
      const who = (issuer: string, subject: string, name: string) =>
        permissionsOf(st, identity(issuer, subject, `${name}@example.com`), false)
      expect(await run(st.sql`SELECT subject FROM auth_identities ORDER BY subject`.values)).toEqual([
        ["moved-new"],
        ["moved-old"],
        ["ordinary"],
        ["switched-new"],
        ["waiting-old"]
      ])
      expect(await run(userByEmail(st.sql, "waiting@example.com"))).toMatchObject({
        id: "waiting-2",
        status: "pending",
        roles: ["chat"],
        issuer: B
      })
      for (const claim of [false, true])
        expect(await permissionsOf(st, identity(A, "waiting-old", "waiting@example.com"), claim)).toEqual([])
      // Not even the default role, whatever its address is now.
      for (const claim of [false, true])
        for (const name of ["moved", "renamed"])
          expect(await permissionsOf(st, identity(A, "moved-old", `${name}@example.com`), claim)).toEqual([])
      expect((await run(loadGuard(st, through(A, B)))).canManage(identity(A, "moved-old", "renamed@example.com"))).toBe(
        false
      )
      expect(await run(st.sql.unsafe("PRAGMA foreign_key_check").values)).toEqual([])
      const chat = ["inference:chat"]
      expect(await permissionsOf(st, identity(B, "them", "waiting@example.com"))).toEqual(chat)
      expect(await who(B, "moved-new", "moved")).toEqual(chat)
      expect(await who(A, "switched-new", "switched")).toEqual(chat)
      expect(await who(A, "ordinary", "renamed")).toEqual(chat)
    } finally {
      await close(st)
    }
  })

  test("removing someone drops the tool servers of whoever that keeps out, however they sign in", async () => {
    const st = await storeWith(chatAndBoss())
    const server = { name: "N", address: "https://n.example/", ownNetwork: false, header: "", secret: "s" }
    const adds = (id: string, issuer = "", subject = "", email = "") =>
      run(addToolServer(st, { id, issuer, subject, email }, id, server, { tools: [], leftOut: 0 }))
    const team = "https://team.cloudflareaccess.com"
    const link = magicIssuer(TEST_ORIGIN)
    for (const [email, issuer] of [
      ["cloudflare@example.com", team],
      ["shared@example.com", A],
      ["other@example.com", B],
      ["link@example.com", link]
    ] as const)
      await run(inviteUser(st, email, ["chat"], issuer))
    const linkId = (await run(userByEmail(st.sql, "link@example.com"))).id
    // Each signs in once. No session is kept of a Cloudflare Access sign-in, so none is made here.
    await permissionsOf(st, identity(team, "c", "cloudflare@example.com"))
    await permissionsOf(st, identity(A, "s", "shared@example.com"))
    await permissionsOf(st, identity(B, "o", "other@example.com"))
    await permissionsOf(st, identity(link, linkId, "link@example.com"))

    // Their provider has given them another address since.
    await adds("cloudflare, renamed", team, "c", "new@example.com")
    await adds("shared", A, "s", "shared@example.com")
    // Another provider vouches for the same address, and that person has no record of their own.
    await adds("shared, elsewhere", B, "x", "shared@example.com")
    // This one has, so removing the other leaves them in.
    await adds("other, same address now", B, "o", "shared@example.com")
    await adds("link", link, linkId, "link@example.com")
    await adds("on this computer")
    const left = async () =>
      (await run(st.sql<{ id: string }>`SELECT id FROM tool_servers ORDER BY id`)).map((r) => r.id)

    await run(removeUser(st, "cloudflare@example.com"))
    expect(await left()).not.toContain("cloudflare, renamed")
    expect(await permissionsOf(st, identity(B, "x", "shared@example.com"))).toEqual([])
    await run(setUserStatus(st, "shared@example.com", "disabled"))
    expect(await left()).toContain("shared")
    await run(removeUser(st, "shared@example.com"))
    await run(removeUser(st, "link@example.com"))
    expect(await left()).toEqual(["on this computer", "other, same address now"])
    expect(await permissionsOf(st, identity(B, "o", "shared@example.com"))).toEqual(["inference:chat"])

    // Someone removed while the server was asked for its tools keeps none either.
    await adds("too late", A, "s", "shared@example.com")
    expect(await left()).not.toContain("too late")

    // Without a policy nobody is kept out, so what they add stays.
    await run(removeUser(st, "other@example.com"))
    await run(clearPolicy(st))
    await adds("let in again", A, "s", "shared@example.com")
    expect(await left()).toEqual(["let in again", "on this computer"])
  })

  test("a removed or disabled address stays out through any provider, whatever a binding says", async () => {
    const emails = ["gone@example.com", "off@example.com"]
    const st = await storeWith({ ...chatAndBoss(...emails.map((e) => byEmail("boss", e, A))), defaultRole: "chat" })
    for (const email of emails) await run(inviteUser(st, email, ["chat"], A))
    await run(removeUser(st, "gone@example.com"))
    await run(setUserStatus(st, "off@example.com", "disabled"))
    for (const email of emails)
      for (const issuer of [A, B])
        for (const claim of [false, true])
          expect([email, issuer, await permissionsOf(st, identity(issuer, email, email), claim)]).toEqual([
            email,
            issuer,
            []
          ])
    expect(await permissionsOf(st, identity(B, "new", "new@example.com"))).toEqual(["inference:chat"])
  })
})

describe("naming the provider a binding trusts", () => {
  /** Two bindings and an invitation that name no provider, so grant nothing. */
  const unnamed = async () => {
    const st = await storeWith(
      policy(
        [role("owner", ...PERMISSIONS), role("chat", "inference:chat")],
        [byEmail("owner", "owner@example.com"), byDomain("chat", "example.com")]
      )
    )
    await run(inviteUser(st, "pending@example.com", ["chat"], ""))
    return st
  }
  const owner = (issuer: string) => identity(issuer, "owner", "owner@example.com")
  const unbound = async (st: Store) => unboundTotal(await run(countUnbound(st.sql)))

  test("with one provider they all come to name it, and later ones change nothing", async () => {
    const st = await unnamed()
    expect(await permissionsOf(st, owner(A))).toEqual([])
    const log = capture()
    await log.runner(nameBindingIssuers(st, through(A)))
    expect(log.events("auth.issuers-adopted")[0]).toContain(`"count":3`)
    expect((await permissionsOf(st, owner(A))).length).toBe(PERMISSIONS.length)
    expect(await run(adoptBindingIssuers(st, through(A, B)))).toBe(0)
    expect(await permissionsOf(st, owner(B))).toEqual([])
    expect((await run(listUsers(st)))[0]?.issuer).toBe(A)
  })

  test("with several it warns rather than guesses, until told which", async () => {
    const st = await unnamed()
    const cfg = through(A, B)
    const log = capture()
    await log.runner(nameBindingIssuers(st, cfg))
    expect(log.events("auth.bindings-unbound").length).toBe(3)
    expect(log.text()).toContain("local-base access bindings adopt --issuer")
    expect(await unbound(st)).toBe(3)
    for (const issuer of [A, B]) expect(await permissionsOf(st, owner(issuer))).toEqual([])
    expect((await attempt(adoptBindingIssuer(st, cfg, C))).ok).toBe(false)
    expect(await run(adoptBindingIssuer(st, cfg, B))).toBe(3)
    expect(await unbound(st)).toBe(0)
    expect((await permissionsOf(st, owner(B))).length).toBe(PERMISSIONS.length)
  })

  test("with none it waits, quietly", async () => {
    const st = await unnamed()
    const log = capture()
    await log.runner(nameBindingIssuers(st, undefined))
    expect([log.lines, await unbound(st)]).toEqual([[], 3])
  })

  test("removed people are not waiting, and people already linked keep their provider", async () => {
    const st = await storeWith(chatAndBoss())
    await run(inviteUser(st, "gone@example.com", ["boss"], ""))
    expect(await unbound(st)).toBe(1)
    await run(removeUser(st, "gone@example.com"))
    expect(await unbound(st)).toBe(0)
    await run(inviteUser(st, "linked@example.com", ["chat"], B))
    const linked = identity(B, "linked", "linked@example.com")
    await permissionsOf(st, linked)
    await sqlExec(st, `DELETE FROM invitation_issuers`)
    expect([await unbound(st), await run(adoptBindingIssuers(st, through(A, B)))]).toEqual([0, 1])
    expect((await run(userByEmail(st.sql, "linked@example.com"))).issuer).toBe(B)
  })

  const me = identity(B, "me", "ME@example.com")
  test.each<[string, Array<string>, Identity | undefined, string]>([
    ["one provider", [A], undefined, A],
    ["several", [A, B], undefined, "issuer-required"],
    ["several, for the caller's own address", [A, B], me, B],
    ["several, none of them the caller's", [A, C], me, "issuer-required"],
    ["none", [], undefined, ""]
  ])("a new binding with %s", (_, issuers, caller, want) => {
    const p = policy(
      [role("a", "access:manage")],
      [byEmail("a", "me@example.com"), byEmail("a", "named@example.com", C)]
    )
    expect(bindIssuers(p, issuers, caller)?.code ?? p.bindings[0]!.issuer).toBe(want)
    expect(p.bindings[1]!.issuer).toBe(C)
  })

  test.each([
    ["named and configured", B, [A, B], B],
    ["named, not configured", C, [A, B], "issuer-unknown"],
    ["not named, one provider", "", [A], A],
    ["not named, several", "", [A, B], "issuer-required"],
    ["not named, no provider", "", [], ""],
    ["named, no provider", A, [], A]
  ])("an invitation: %s", (_, named, issuers, want) => {
    const got = inviteIssuer(named, "x@example.com", issuers, undefined)
    expect(got instanceof AccessError ? got.code : got).toBe(want)
  })

  test("the issuers a configuration trusts", () => {
    expect(issuersOf(undefined)).toEqual([])
    expect(issuersOf(cloudflare())).toEqual(["https://team.cloudflareaccess.com"])
    expect(issuersOf(direct([], oidcReg("b", B), oidcReg("a", A), oidcReg("c", A), magicReg()))).toEqual([
      A,
      B,
      magicIssuer(TEST_ORIGIN)
    ])
  })
})

describe("the policy store", () => {
  test("looking up what someone may do does not wait for a writer", async () => {
    const st = await storeWith(starterPolicy("person@example.com", ISSUER))
    const writer = new Database(st.path)
    writer.run("BEGIN IMMEDIATE")
    try {
      // The writer only lets go below, so a lookup that waited for it would fail as busy.
      expect((await permissionsOf(st, identity(ISSUER, "s", "person@example.com"))).length).toBeGreaterThan(0)
    } finally {
      writer.run("ROLLBACK")
      writer.close()
    }
  })

  const twoRoles = () => chatAndBoss()
  const bossOnly = () => ({ ...twoRoles(), roles: [twoRoles().roles[1]!] })
  test.each([
    ["applying a policy", "auth_user_roles", (st: Store) => applyPolicy(st, bossOnly())],
    ["clearing the policy", "auth_users", (st: Store) => clearPolicy(st)]
  ] as const)("%s stops, changing nothing, when it cannot read %s", async (_, table, change) => {
    const st = await storeWith(twoRoles())
    await sqlExec(st, `ALTER TABLE ${table} RENAME TO ${table}_kept`)
    expect(await outcome(change(st))).not.toBe("ok")
    expect(await count(st, `SELECT COUNT(*) FROM auth_roles`)).toBe(2)
    expect(await count(st, `SELECT COUNT(*) FROM auth_settings`)).toBe(1)
  })

  test("is cleared only once no managed user is left", async () => {
    const st = await storeWith(twoRoles())
    await run(inviteUser(st, "friend@example.com", ["chat"], A))
    expect(await attempt(clearPolicy(st))).toMatchObject({ ok: false, error: { code: "policy-conflict" } })
    expect(revision(await run(loadPolicy(st.sql)))).toBeString()
    await run(removeUser(st, "friend@example.com"))
    expect([await run(clearPolicy(st)), await run(clearPolicy(st))]).toEqual([true, false])
    expect(revision(await run(loadPolicy(st.sql)))).toBeUndefined()
    expect(await count(st, `SELECT COUNT(*) FROM binding_issuers`)).toBe(0)
  })

  test("a policy it cannot read is an error, not an empty one", async () => {
    const st = await storeWith(twoRoles())
    await sqlExec(st, `PRAGMA legacy_alter_table = ON`)
    await sqlExec(st, `ALTER TABLE auth_roles RENAME TO auth_roles_gone`)
    expect((await attempt(loadPolicy(st.sql))).ok).toBe(false)
    expect(permissionsOf(st, identity(ISSUER, "boss"))).rejects.toThrow()
  })

  test("a role change that fails part way leaves the roles as they were", async () => {
    const st = await storeWith(twoRoles())
    await run(inviteUser(st, "friend@example.com", ["chat"], A))
    await refuseWrites(st, "DELETE", "auth_user_roles")
    expect(await outcome(replaceUserRoles(st, "friend@example.com", ["boss"]))).not.toBe("ok")
    expect((await run(userByEmail(st.sql, "friend@example.com"))).roles).toEqual(["chat"])
  })

  test("a change to a person that changes nothing writes nothing", async () => {
    const st = await storeWith(twoRoles())
    const email = "friend@example.com"
    await run(inviteUser(st, email, ["chat", "boss"], A))
    expect((await run(setUserStatus(st, email, "disabled"))).changed).toBe(true)
    await refuseWrites(st, "UPDATE", "auth_users")
    await refuseWrites(st, "DELETE", "auth_user_roles")
    expect((await run(replaceUserRoles(st, email, ["boss", "chat"]))).changed).toBe(false)
    expect((await run(setUserStatus(st, email, "disabled"))).changed).toBe(false)
  })

  test("refuses a policy that lets nobody manage access or names a missing default, and an invitation with no role", async () => {
    const st = await testStore()
    expect(await outcome(applyPolicy(st, policy([role("chat", "inference:chat")])))).toBe("PolicyLockoutError")
    expect(await outcome(applyPolicy(st, { ...twoRoles(), defaultRole: "missing" }))).not.toBe("ok")
    await run(applyPolicy(st, twoRoles()))
    expect(await outcome(inviteUser(st, "friend@example.com", [], A))).not.toBe("ok")
  })

  test("a clone can be normalized and changed without the original changing", () => {
    const p = policy(
      [role("admin", "models:read", "access:manage", "models:read")],
      [byEmail("admin", "Owner@Example.com")]
    )
    const before = policyJSON(p)
    const c = clonePolicy(p)
    expect([normalizePolicy(c), bindIssuers(c, [A], undefined)]).toEqual([undefined, undefined])
    expect(c.bindings[0]).toMatchObject({ email: "owner@example.com", issuer: A })
    expect(policyJSON(p)).toBe(before)
  })
})
