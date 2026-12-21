// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/auth/policy_read_test.go and missing_role_test.go. */
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { evaluatePolicy, type Identity, resolvePolicy } from "../../src/auth/decision.ts"
import { binding, type Policy, starterPolicy } from "../../src/auth/policy.ts"
import { applyPolicy } from "../../src/auth/policyStore.ts"
import { inviteUser, userByEmail } from "../../src/auth/users.ts"
import type { Store } from "../../src/store/handle.ts"
import { run } from "../store/helpers.ts"
import { attempt, setup, sqlExec, testStore } from "./helpers.ts"

setup()

/** A decision, which a configured policy always gives. */
const decide = async (st: Store, id: Identity, claim: boolean) => {
  const d = await run(resolvePolicy(st, id, claim))
  if (d === undefined) throw new Error("no policy")
  return d
}

const issuer = "https://idp.example"

/** Takes the database's write lock on a connection of its own, as any writer does. */
const holdWriteLock = (st: Store): (() => void) => {
  const db = new Database(st.path)
  db.run("BEGIN IMMEDIATE")
  return () => {
    db.run("ROLLBACK")
    db.close()
  }
}

describe("policy reads", () => {
  test("looking up what a signed-in person may do doesn't take the write lock", async () => {
    const st = await testStore()
    await run(applyPolicy(st, starterPolicy("person@example.com", issuer)))
    const release = holdWriteLock(st)
    try {
      const started = Date.now()
      const d = await decide(st, { issuer, subject: "s", verifiedEmail: "person@example.com" }, true)
      expect(d.permissions.length).toBeGreaterThan(0)
      expect(Date.now() - started).toBeLessThan(2000)
    } finally {
      release()
    }
  })

  test("a claim goes round again with the lock", async () => {
    const st = await testStore()
    await run(applyPolicy(st, starterPolicy("owner@example.com", issuer)))
    const email = "invited@example.com"
    expect((await run(inviteUser(st, email, ["admin"], issuer))).status).toBe("pending")
    const id: Identity = { issuer, subject: "invited-subject", verifiedEmail: email }
    await run(resolvePolicy(st, id, false))
    expect((await run(userByEmail(st.sql, email))).status).toBe("pending")
    expect((await run(resolvePolicy(st, id, true)))?.permissions.length).toBeGreaterThan(0)
    expect((await run(userByEmail(st.sql, email))).status).toBe("active")
  })

  test("the read-only look stops at a claim", async () => {
    const st = await testStore()
    await run(applyPolicy(st, starterPolicy("owner@example.com", issuer)))
    const email = "invited@example.com"
    await run(inviteUser(st, email, ["admin"], issuer))
    const id: Identity = { issuer, subject: "invited-subject", verifiedEmail: email }
    const first = await attempt(evaluatePolicy(st, id, true, true))
    expect(first.ok ? "ok" : first.error._tag).toBe("PolicyWritesError")
    expect((await run(userByEmail(st.sql, email))).status).toBe("pending")
    await run(resolvePolicy(st, id, true))
    await sqlExec(
      st,
      `UPDATE auth_users SET status = 'pending' WHERE id = (SELECT user_id FROM auth_user_emails WHERE email = ?)`,
      email
    )
    const second = await attempt(evaluatePolicy(st, id, true, true))
    expect(second.ok ? "ok" : second.error._tag).toBe("PolicyWritesError")
    expect((await run(userByEmail(st.sql, email))).status).toBe("pending")
    expect((await run(resolvePolicy(st, id, true)))?.permissions.length).toBeGreaterThan(0)
  })
})

/** Writes rows with foreign keys off, as an edited copy of the database could hold them. */
const plant = async (st: Store, ...statements: ReadonlyArray<string>) => {
  await sqlExec(st, `PRAGMA foreign_keys=OFF`)
  try {
    for (const s of statements) await sqlExec(st, s)
  } finally {
    await sqlExec(st, `PRAGMA foreign_keys=ON`)
  }
}

const ownerPolicy = (): Policy => ({
  roles: [{ name: "owner", description: "Owner", permissions: ["access:manage"] }],
  bindings: [binding({ kind: "subject", role: "owner", issuer: "https://id.example.com", subject: "the-owner" })],
  defaultRole: undefined
})

describe("missing roles", () => {
  const iss = "https://id.example.com"
  const subject = "someone"
  const email = "someone@example.com"
  const someone: Identity = { issuer: iss, subject, verifiedEmail: email }
  const permissions = `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('ghost', 'access:manage'), ('ghost', 'keys:manage')`
  const cases: Array<[string, ReadonlyArray<string>, Identity]> = [
    [
      "the default role",
      [`UPDATE auth_settings SET default_role_id = 'ghost' WHERE id = 'default'`],
      { issuer: iss, subject: "anyone at all", verifiedEmail: "" }
    ],
    [
      "a subject's binding",
      [
        `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b', 'ghost', '${iss}', '${subject}')`
      ],
      someone
    ],
    [
      "an email's binding",
      [
        `INSERT INTO auth_email_role_bindings (id, role_id, email) VALUES ('b', 'ghost', '${email}')`,
        `INSERT INTO go_binding_issuers (kind, role_id, value, issuer) VALUES ('email', 'ghost', '${email}', '${iss}')`
      ],
      someone
    ],
    [
      "a domain's binding",
      [
        `INSERT INTO auth_domain_role_bindings (id, role_id, domain) VALUES ('b', 'ghost', 'example.com')`,
        `INSERT INTO go_binding_issuers (kind, role_id, value, issuer) VALUES ('email-domain', 'ghost', 'example.com', '${iss}')`
      ],
      someone
    ],
    [
      "a person's role",
      [
        `INSERT INTO auth_users (id, status, created_at, updated_at) VALUES ('u', 'active', 'x', 'x')`,
        `INSERT INTO auth_identities (id, user_id, issuer, subject, verified_email, created_at, last_seen_at) VALUES ('i', 'u', '${iss}', '${subject}', '${email}', 'x', 'x')`,
        `INSERT INTO auth_user_roles (user_id, role_id) VALUES ('u', 'ghost')`
      ],
      someone
    ]
  ]
  for (const [name, rows, as] of cases)
    test(`a role that does not exist grants nothing: ${name}`, async () => {
      const st = await testStore()
      await run(applyPolicy(st, ownerPolicy()))
      await plant(st, permissions, ...rows)
      const d = await decide(st, as, false)
      expect([d.permissions, d.matchedRoles]).toEqual([[], []])
      const owner = await decide(st, { issuer: iss, subject: "the-owner", verifiedEmail: "" }, false)
      expect(owner.permissions).toEqual(["access:manage"])
    })

  test("a failure reading a role is an error", async () => {
    const st = await testStore()
    await run(applyPolicy(st, ownerPolicy()))
    await plant(st, `PRAGMA legacy_alter_table=ON`, `ALTER TABLE auth_roles RENAME TO auth_roles_gone`)
    const r = await attempt(resolvePolicy(st, { issuer: iss, subject: "the-owner", verifiedEmail: "" }, false))
    expect(r.ok).toBe(false)
  })

  test("a missing role leaves a real one alone", async () => {
    const st = await testStore()
    await run(
      applyPolicy(st, {
        roles: [
          { name: "owner", description: "Owner", permissions: ["access:manage"] },
          { name: "chat", description: "Chat", permissions: ["inference:chat"] }
        ],
        bindings: [
          binding({ kind: "subject", role: "owner", issuer: iss, subject: "the-owner" }),
          binding({ kind: "subject", role: "chat", issuer: iss, subject: "someone" })
        ],
        defaultRole: undefined
      })
    )
    await plant(
      st,
      `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('ghost', 'keys:manage')`,
      `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b', 'ghost', '${iss}', 'someone')`
    )
    const d = await decide(st, { issuer: iss, subject: "someone", verifiedEmail: "" }, false)
    expect([d.permissions, d.matchedRoles]).toEqual([["inference:chat"], ["chat"]])
  })
})
