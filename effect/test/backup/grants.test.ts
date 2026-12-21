// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Who has which role, as a restore's report says it (grants_test.go). */
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { join } from "node:path"
import {
  AGAINST_DIFFERS,
  AGAINST_GONE,
  AGAINST_NEW,
  AGAINST_UNREADABLE,
  line,
  lineText
} from "../../src/backup/signin.ts"
import { compareGrants, type Grant, GRANTS_CHANGED_CAUTION, readGrants } from "../../src/backup/grants.ts"
import { makeClient } from "../../src/store/sqlite.ts"
import {
  ALL_SECRETS,
  cleanUpAfterAll,
  editedBackup,
  fail,
  ISSUER_A,
  ok,
  onRootDB,
  OWNER_ROLE,
  stageReport,
  tempDir,
  withRole,
  withStore
} from "./helpers.ts"

cleanUpAfterAll()

const grantsIn = (...statements: ReadonlyArray<string>) =>
  withStore(join(tempDir(), "local-base.db"), (st) =>
    Effect.gen(function* () {
      for (const s of [...OWNER_ROLE, ...statements]) yield* st.sql.unsafe(s)
      return yield* readGrants(st.sql)
    })
  )

/** readGrants on a database the store didn't make: the tables are whatever a test creates. */
const grantsOf = (db: Database) => Effect.flatMap(makeClient(db, false), (sql) => readGrants(sql))

describe("roles", () => {
  // Each way of having a role reads as what it is.
  const person = (id: string, status: string) => [
    `INSERT INTO auth_users (id, status, created_at, updated_at) VALUES ('${id}', '${status}', 'x', 'x')`,
    `INSERT INTO auth_user_roles (user_id, role_id) VALUES ('${id}', 'owner')`,
    `INSERT INTO auth_user_emails (user_id, email) VALUES ('${id}', '${id}@example.com')`
  ]
  for (const [name, rows, want] of [
    [
      "a subject",
      [
        `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b', 'owner', '${ISSUER_A}', 'someone')`
      ],
      `subject someone at ${ISSUER_A}`
    ],
    [
      "an address",
      [
        `INSERT INTO auth_email_role_bindings (id, role_id, email) VALUES ('b', 'owner', 'a@example.com')`,
        `INSERT INTO go_binding_issuers (kind, role_id, value, issuer) VALUES ('email', 'owner', 'a@example.com', '${ISSUER_A}')`
      ],
      `a@example.com, signing in through ${ISSUER_A}`
    ],
    [
      "an address with no provider",
      [`INSERT INTO auth_email_role_bindings (id, role_id, email) VALUES ('b', 'owner', 'a@example.com')`],
      "a@example.com, once a sign-in provider is chosen"
    ],
    [
      "a domain",
      [
        `INSERT INTO auth_domain_role_bindings (id, role_id, domain) VALUES ('b', 'owner', 'example.com')`,
        `INSERT INTO go_binding_issuers (kind, role_id, value, issuer) VALUES ('email-domain', 'owner', 'example.com', '${ISSUER_A}')`
      ],
      `anyone at example.com, signing in through ${ISSUER_A}`
    ],
    [
      "someone who has signed in",
      [
        ...person("u", "active"),
        `INSERT INTO auth_identities (id, user_id, issuer, subject, verified_email, created_at, last_seen_at) VALUES ('i', 'u', '${ISSUER_A}', 'them', NULL, 'x', 'x')`
      ],
      `subject them at ${ISSUER_A}`
    ],
    [
      "someone invited",
      [...person("u", "pending"), `INSERT INTO go_invitation_issuers (user_id, issuer) VALUES ('u', '${ISSUER_A}')`],
      `u@example.com, invited, signing in through ${ISSUER_A}`
    ]
  ] as const) {
    test(`each way of having a role is named: ${name}`, async () => {
      const g = await grantsIn(...rows)
      expect(g.length).toBe(1)
      expect(g[0]?.role).toBe("owner")
      expect(g[0]?.gives.value).toBe("access:manage, keys:manage")
      expect(g[0]?.who.map((w) => w.value)).toEqual([want])
    })
  }

  // A person an admin has disabled or removed isn't reached by the role, so isn't listed.
  test("someone who cannot use a role is not listed", async () => {
    for (const status of ["disabled", "removed"]) {
      const g = await grantsIn(
        `INSERT INTO auth_users (id, status, created_at, updated_at) VALUES ('u', '${status}', 'x', 'x')`,
        `INSERT INTO auth_user_roles (user_id, role_id) VALUES ('u', 'owner')`,
        `INSERT INTO auth_identities (id, user_id, issuer, subject, verified_email, created_at, last_seen_at) VALUES ('i', 'u', '${ISSUER_A}', 'them', NULL, 'x', 'x')`
      )
      expect([status, g[0]?.who]).toEqual([status, []])
    }
  })

  // A strong role with nobody bound to it isn't harmless if it's the default, so it says so.
  test("the default role is marked", async () => {
    const g = await grantsIn(
      `INSERT INTO auth_roles (id, name, description, created_at, updated_at) VALUES ('member', 'member', 'x', 'x', 'x')`,
      `INSERT INTO auth_settings (id, default_role_id, updated_at) VALUES ('default', 'member', 'x')`
    )
    expect(g.map((x) => [x.role, x.default])).toEqual([
      ["member", true],
      ["owner", false]
    ])
  })

  // A failed read is an error, and never reads as having no roles.
  test("a failed read of roles is an error", async () => {
    const db = new Database(join(tempDir(), "empty.db"))
    db.close()
    await fail(grantsOf(db))
  })

  // One table that's there and can't be read is enough, whatever the others say.
  for (const tables of [
    ["auth_roles"],
    ["auth_role_permissions"],
    ["auth_subject_role_bindings"],
    ["auth_email_role_bindings"],
    ["auth_domain_role_bindings"],
    ["auth_settings"],
    ["auth_user_roles", "auth_users", "auth_identities"],
    ["auth_user_roles", "auth_users", "auth_identities", "auth_user_emails"]
  ]) {
    test(`a failed read of any role table is an error: ${tables.join("-")}`, async () => {
      const db = new Database(join(tempDir(), "broken.db"))
      try {
        for (const t of tables) db.run(`CREATE TABLE ${t} (nothing_useful TEXT)`)
        await fail(grantsOf(db))
      } finally {
        db.close()
      }
    })
  }

  // A database with none of these tables can be read, and has no roles. That's a root from before them.
  test("a database with no access tables has no roles", async () => {
    const db = new Database(join(tempDir(), "empty.db"))
    try {
      expect(await ok(grantsOf(db))).toEqual([])
    } finally {
      db.close()
    }
  })

  // Each table this reads, gone in turn: a root last opened by an older version isn't unreadable.
  for (const [table, rows, want] of [
    [
      "go_binding_issuers",
      [`INSERT INTO auth_email_role_bindings (id, role_id, email) VALUES ('b', 'owner', 'a@example.com')`],
      "a@example.com, once a sign-in provider is chosen"
    ],
    [
      "go_binding_issuers",
      [`INSERT INTO auth_domain_role_bindings (id, role_id, domain) VALUES ('b', 'owner', 'example.com')`],
      "anyone at example.com, once a sign-in provider is chosen"
    ],
    [
      "go_invitation_issuers",
      [
        `INSERT INTO auth_users (id, status, created_at, updated_at) VALUES ('u', 'pending', 'x', 'x')`,
        `INSERT INTO auth_user_roles (user_id, role_id) VALUES ('u', 'owner')`,
        `INSERT INTO auth_user_emails (user_id, email) VALUES ('u', 'u@example.com')`
      ],
      "u@example.com, invited, once a sign-in provider is chosen"
    ],
    ...[
      "auth_subject_role_bindings",
      "auth_email_role_bindings",
      "auth_domain_role_bindings",
      "auth_user_roles",
      "auth_users",
      "auth_identities",
      "auth_user_emails",
      "auth_settings",
      "auth_role_permissions"
    ].map((t) => [t, [], ""] as const)
  ] as const) {
    test(`a table that is not there has no rows: ${table} ${want.length}`, async () => {
      const g = await grantsIn(...rows, `DROP TABLE ${table}`)
      expect(g.map((x) => x.role)).toEqual(["owner"])
      if (want !== "") expect(g[0]?.who.map((w) => w.value)).toEqual([want])
    })
  }
})

describe("roles set against this root's", () => {
  // What a file takes away is as much a change as what it adds.
  test("someone the file takes off a role is said", async () => {
    const { rootDir, file } = await withRole()
    await onRootDB(
      join(rootDir, "local-base.db"),
      `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b2', 'owner', '${ISSUER_A}', 'zz-added-later')`
    )
    const rep = await stageReport(file, rootDir, true)
    const who = rep.grants[0]?.who ?? []
    expect(who.map((w) => [w.value, w.against])).toEqual([
      [`subject zz-added-later at ${ISSUER_A}`, AGAINST_GONE],
      [`subject the-owner at ${ISSUER_A}`, ""]
    ])
    expect(rep.rolesGone).toEqual([])
    expect(rep.cautions).toContain(GRANTS_CHANGED_CAUTION)
  })

  // Someone new and someone leaving both go ahead of who stays, or a cap could hide them.
  test("whose role changes comes first", async () => {
    const { rootDir, file } = await withRole()
    const bad = await editedBackup(
      file,
      `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b3', 'owner', '${ISSUER_A}', 'zz-new')`
    )
    await onRootDB(
      join(rootDir, "local-base.db"),
      `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b2', 'owner', '${ISSUER_A}', 'zz-leaving')`
    )
    const who = (await stageReport(bad, rootDir, true)).grants[0]?.who ?? []
    expect(who.map((w) => w.against)).toEqual([AGAINST_NEW, AGAINST_GONE, ""])
    expect(who[2]?.value).toBe(`subject the-owner at ${ISSUER_A}`)
  })

  test("a role the file does not have is said", async () => {
    const { rootDir, file } = await withRole()
    await onRootDB(
      join(rootDir, "local-base.db"),
      `INSERT INTO auth_roles (id, name, description, created_at, updated_at) VALUES ('s', 'support', 'x', 'x', 'x')`,
      `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('s', 'models:read')`,
      `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b2', 's', '${ISSUER_A}', 'helper')`
    )
    const rep = await stageReport(file, rootDir, true)
    expect(rep.grants.map((g) => g.role)).toEqual(["owner"])
    expect(rep.rolesGone.length).toBe(1)
    const g = rep.rolesGone[0]
    expect(g?.role).toBe("support")
    expect(g?.gives.value).toBe("models:read")
    expect(g?.who.map((w) => [w.value, w.against])).toEqual([[`subject helper at ${ISSUER_A}`, AGAINST_GONE]])
    expect(rep.cautions).toContain(GRANTS_CHANGED_CAUTION)
  })

  // The role a file drops can be the only one there is.
  test("a file with no roles over a root with one is said", async () => {
    const { rootDir, file } = await withRole()
    const bad = await editedBackup(
      file,
      `DELETE FROM auth_subject_role_bindings`,
      `DELETE FROM auth_role_permissions`,
      `DELETE FROM auth_settings`,
      `DELETE FROM auth_roles`
    )
    const rep = await stageReport(bad, rootDir, true)
    expect(rep.grants).toEqual([])
    expect(rep.rolesGone.map((g) => g.role)).toEqual(["owner"])
    expect(rep.cautions).toContain(GRANTS_CHANGED_CAUTION)
  })

  // A new root has nothing to lose, and a root that can't be read can't say what it would.
  test("nothing is said to go when there is nothing to compare", async () => {
    const { file } = await withRole()
    expect((await stageReport(file, join(tempDir(), "target"), false)).rolesGone).toEqual([])
    const { gone, changed } = compareGrants(
      [{ role: "owner", gives: line({ value: "" }), default: false, who: [] }],
      [{ role: "support", gives: line({ value: "" }), default: false, who: [] }],
      new Error("context canceled")
    )
    expect(gone).toEqual([])
    expect(changed).toBe(true)
  })

  // A file adding someone to a strong role: named, marked, first in the list, and cautioned.
  test("someone new to a role is marked", async () => {
    const { rootDir, file } = await withRole()
    const bad = await editedBackup(
      file,
      `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b2', 'owner', 'https://z.example.com', 'zz-added')`
    )
    const rep = await stageReport(bad, rootDir, true)
    expect(rep.grants[0]?.who.map((w) => [w.value, w.against])).toEqual([
      ["subject zz-added at https://z.example.com", AGAINST_NEW],
      [`subject the-owner at ${ISSUER_A}`, ""]
    ])
    expect(rep.cautions).toContain(GRANTS_CHANGED_CAUTION)
  })

  // A role giving more than this root's, under the same name.
  test("a role giving something else is said", async () => {
    const { rootDir, file } = await withRole()
    const bad = await editedBackup(
      file,
      `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('owner', 'models:manage')`
    )
    const rep = await stageReport(bad, rootDir, true)
    const got = rep.grants[0]?.gives
    expect(got?.against).toBe(AGAINST_DIFFERS)
    expect(got?.thisRoot).toBe("access:manage, keys:manage")
    expect(got?.value).toBe("access:manage, keys:manage, models:manage")
    expect(rep.cautions).toContain(GRANTS_CHANGED_CAUTION)
  })

  test("a role new to this root is said", async () => {
    const { rootDir, file } = await withRole()
    const bad = await editedBackup(
      file,
      `INSERT INTO auth_roles (id, name, description, created_at, updated_at) VALUES ('new', 'new-role', 'x', 'x', 'x')`,
      `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('new', 'keys:manage')`,
      `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b2', 'new', '${ISSUER_A}', 'added')`
    )
    const g = (await stageReport(bad, rootDir, true)).grants.find((x) => x.role === "new-role")
    expect(g?.gives.against).toBe(AGAINST_NEW)
    expect(g?.who[0]?.against).toBe(AGAINST_NEW)
  })

  test("the same roles say nothing more", async () => {
    const { rootDir, file } = await withRole()
    const rep = await stageReport(file, rootDir, true)
    expect(rep.grants[0]?.gives.against).toBe("")
    expect(rep.grants[0]?.who[0]?.against).toBe("")
    expect(rep.cautions).not.toContain(GRANTS_CHANGED_CAUTION)
  })

  test("a new root compares roles with nothing", async () => {
    const { file } = await withRole()
    const rep = await stageReport(file, join(tempDir(), "target"), false)
    expect(rep.grants[0]?.gives.against).toBe("")
    expect(rep.grants[0]?.who[0]?.against).toBe("")
    expect(rep.cautions).not.toContain(GRANTS_CHANGED_CAUTION)
  })

  test("a role that gives nothing on this root says so", () => {
    const grants: Array<Grant> = [{ role: "owner", gives: line({ value: "keys:manage" }), default: false, who: [] }]
    expect(
      compareGrants(grants, [{ role: "owner", gives: line({ value: "" }), default: false, who: [] }], undefined).changed
    ).toBe(true)
    expect(lineText(grants[0]?.gives ?? line({ value: "" }), "gives")).toBe("keys:manage (this root gives nothing)")
  })

  // What this root has can't be read: that's said, and it isn't taken for having none.
  test("roles this root has being unreadable is said", () => {
    const grants: Array<Grant> = [
      { role: "owner", gives: line({ value: "keys:manage" }), default: false, who: [line({ value: "someone at x" })] }
    ]
    expect(compareGrants(grants, [], new Error("context canceled")).changed).toBe(true)
    expect(grants[0]?.gives.against).toBe(AGAINST_UNREADABLE)
  })

  // Addresses are what this report is for, so they're here. Nothing else from those tables is.
  test("the roles in the report hold no secrets", async () => {
    const { file } = await withRole()
    const b = JSON.stringify((await stageReport(file, join(tempDir(), "target"), false)).grants)
    for (const s of ALL_SECRETS) expect(b).not.toContain(s)
  })
})
