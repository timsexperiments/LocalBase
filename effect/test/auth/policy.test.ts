// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/auth/policy_clone_test.go, policy_scan_test.go, policy_fail_closed_test.go and
 * users_unchanged_test.go.
 */
import { describe, expect, test } from "bun:test"
import { bindIssuers } from "../../src/auth/issuers.ts"
import { binding, clonePolicy, normalizePolicy, type Policy, policyJSON, starterPolicy } from "../../src/auth/policy.ts"
import { applyPolicy, clearPolicy } from "../../src/auth/policyStore.ts"
import { inviteUser, replaceUserRoles, setUserStatus, userByEmail } from "../../src/auth/users.ts"
import { run } from "../store/helpers.ts"
import { attempt, count, setup, sqlExec, testStore } from "./helpers.ts"

setup()

/** A valid policy that normalizePolicy and bindIssuers both change. */
const canonicalizing = (): Policy => ({
  roles: [
    { name: "admin", description: "Admin", permissions: ["models:read", "access:manage", "models:read"] },
    { name: "chat", description: "Chat", permissions: ["inference:chat"] }
  ],
  bindings: [
    binding({ kind: "email", role: "admin", email: "Owner@Example.com" }),
    binding({ kind: "email-domain", role: "chat", domain: "Example.COM" })
  ],
  defaultRole: "admin"
})

describe("policy clone", () => {
  test("a clone can be checked, bound and changed, and the original stays as it was", () => {
    const p = canonicalizing()
    const before = policyJSON(p)
    const c = clonePolicy(p)
    expect(policyJSON(c)).toBe(before)
    expect(normalizePolicy(c)).toBeUndefined()
    expect(bindIssuers(c, ["https://id.example.com"], undefined)).toBeUndefined()
    expect(policyJSON(c)).not.toBe(before)
    expect(policyJSON(p)).toBe(before)
    const e = clonePolicy(p)
    e.roles[1]!.permissions[0] = "models:read"
    e.bindings[0]!.role = "chat"
    e.defaultRole = "chat"
    expect(policyJSON(p)).toBe(before)
  })

  test("a shallow copy shares its arrays", () => {
    const p = canonicalizing()
    const before = policyJSON(p)
    expect(normalizePolicy({ ...p })).toBeUndefined()
    expect(policyJSON(p)).not.toBe(before)
    expect(p.bindings[0]!.email).toBe("owner@example.com")
    expect(p.roles[0]!.permissions.length).toBe(2)
  })
})

const twoRoles = (): Policy => ({
  roles: [
    { name: "chat", description: "Chat", permissions: ["inference:chat", "access:manage"] },
    { name: "video", description: "Video", permissions: ["inference:video"] }
  ],
  bindings: [binding({ kind: "subject", role: "chat", issuer: "https://id.example.com", subject: "owner" })],
  defaultRole: undefined
})

const chatOnly = (): Policy => ({ ...twoRoles(), roles: [twoRoles().roles[0]!] })

describe("policy store fails closed", () => {
  test("applying a policy stops on a role it cannot read", async () => {
    const st = await testStore()
    await run(applyPolicy(st, chatOnly()))
    for (const q of [
      `PRAGMA foreign_keys = OFF`,
      `ALTER TABLE auth_roles RENAME TO auth_roles_kept`,
      `CREATE TABLE auth_roles (id text PRIMARY KEY, name text, description text, created_at text, updated_at text)`,
      `INSERT INTO auth_roles (id, name, description, created_at, updated_at) VALUES ('broken', NULL, '', '', '')`
    ])
      await sqlExec(st, q)
    const r = await attempt(applyPolicy(st, chatOnly()))
    expect(r.ok).toBe(false)
    if (!r.ok) expect(String(r.error.message)).toContain("Scan")
  })

  test("applying a policy stops when it cannot tell who holds a role", async () => {
    const st = await testStore()
    await run(applyPolicy(st, twoRoles()))
    await sqlExec(st, `ALTER TABLE auth_user_roles RENAME TO auth_user_roles_kept`)
    expect((await attempt(applyPolicy(st, chatOnly()))).ok).toBe(false)
    expect(await count(st, `SELECT COUNT(*) FROM auth_roles WHERE name = 'video'`)).toBe(1)
  })

  test("clearing the policy stops when it cannot tell whether users exist", async () => {
    const st = await testStore()
    await run(applyPolicy(st, twoRoles()))
    await sqlExec(st, `ALTER TABLE auth_users RENAME TO auth_users_kept`)
    const r = await attempt(clearPolicy(st))
    expect(r.ok && r.value).toBe(false)
    expect(r.ok).toBe(false)
    expect(await count(st, `SELECT COUNT(*) FROM auth_roles`)).toBe(2)
    expect(await count(st, `SELECT COUNT(*) FROM auth_settings`)).toBe(1)
  })
})

describe("users", () => {
  test("changing nothing writes nothing", async () => {
    const st = await testStore()
    const issuer = "https://a.example.com"
    await run(applyPolicy(st, starterPolicy("owner@example.com", issuer)))
    await run(inviteUser(st, "friend@example.com", ["member", "admin"], issuer))
    expect((await run(setUserStatus(st, "friend@example.com", "disabled"))).changed).toBe(true)
    for (const q of [
      `CREATE TABLE probe_writes (what TEXT)`,
      `CREATE TRIGGER probe_user AFTER UPDATE ON auth_users BEGIN INSERT INTO probe_writes VALUES ('user'); END`,
      `CREATE TRIGGER probe_roles AFTER DELETE ON auth_user_roles BEGIN INSERT INTO probe_writes VALUES ('roles'); END`
    ])
      await sqlExec(st, q)
    const before = await run(userByEmail(st.sql, "friend@example.com"))
    await Bun.sleep(5)
    const roles = await run(replaceUserRoles(st, "friend@example.com", ["admin", "member"]))
    expect([roles.changed, roles.user.updatedAt]).toEqual([false, before.updatedAt])
    const status = await run(setUserStatus(st, "friend@example.com", "disabled"))
    expect([status.changed, status.user.updatedAt]).toEqual([false, before.updatedAt])
    expect((await run(userByEmail(st.sql, "friend@example.com"))).updatedAt).toBe(before.updatedAt)
    expect(await count(st, `SELECT count(*) FROM probe_writes`)).toBe(0)
    expect((await run(setUserStatus(st, "friend@example.com", "active"))).changed).toBe(true)
    expect(await count(st, `SELECT count(*) FROM probe_writes`)).toBeGreaterThan(0)
  })
})
