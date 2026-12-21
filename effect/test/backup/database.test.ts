// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a restore makes of a backup's database: its definitions and its foreign keys (schema_test.go, foreign_keys_test.go). */
import { beforeAll, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { stage } from "../../src/backup/backup.ts"
import {
  cleanUpAfterAll,
  create,
  editedBackup,
  fail,
  leftovers,
  newRoot,
  ok,
  restore,
  tempDir,
  text
} from "./helpers.ts"

cleanUpAfterAll()

let good = ""
beforeAll(async () => {
  const { r } = await newRoot(tempDir())
  good = (await create(r, false)).output
})

const refusal = async (file: string, parent = tempDir()) => text(await fail(stage(file, join(parent, "target"), false)))

describe("definitions", () => {
  // What SQLite's pragmas don't show is in the definition it keeps. A table or index LocalBase makes has the
  // same definition wherever it was made, so a different one was changed by something else.
  for (const [name, statements, says] of [
    [
      "a CHECK that stops revoking",
      [
        "UPDATE api_keys SET revoked_at = NULL",
        "PRAGMA writable_schema=ON",
        "UPDATE sqlite_master SET sql = replace(sql, '`revoked_at` text', '`revoked_at` text CHECK (revoked_at IS NULL)') WHERE name = 'api_keys'"
      ],
      ["a table defined differently: api_keys"]
    ],
    [
      "a COLLATE on a column",
      [
        "PRAGMA writable_schema=ON",
        "UPDATE sqlite_master SET sql = replace(sql, '`name` text NOT NULL', '`name` text NOT NULL COLLATE NOCASE') WHERE name = 'api_keys'"
      ],
      ["a table defined differently: api_keys"]
    ],
    [
      "an index in another order",
      ["DROP INDEX auth_roles_name_unique", "CREATE UNIQUE INDEX auth_roles_name_unique ON auth_roles (name DESC)"],
      ["an index defined differently: auth_roles_name_unique"]
    ],
    [
      "an index with a condition",
      [
        "DROP INDEX auth_roles_name_unique",
        "CREATE UNIQUE INDEX auth_roles_name_unique ON auth_roles (name) WHERE name != ''"
      ],
      ["an index defined differently: auth_roles_name_unique"]
    ],
    [
      "a missing index",
      ["DROP INDEX auth_roles_name_unique"],
      ["an index this version needs is missing: auth_roles_name_unique"]
    ],
    // SQLite reads a non-breaking space as part of a word, so this column's type swallows NOT.
    [
      "a non-breaking space",
      [
        "PRAGMA writable_schema=ON",
        "UPDATE sqlite_master SET sql = replace(sql, '`name` text NOT NULL', '`name` text' || char(160) || 'NOT NULL') WHERE name = 'api_keys'"
      ],
      ["a table defined differently: api_keys"]
    ],
    [
      "a missing foreign key",
      [
        "PRAGMA writable_schema=ON",
        "UPDATE sqlite_master SET sql = replace(sql, 'FOREIGN KEY (`role_id`) REFERENCES `auth_roles`(`id`) ON UPDATE no action ON DELETE cascade', 'CHECK (1)') WHERE name = 'auth_role_permissions'"
      ],
      [
        "a foreign key this version needs is missing: auth_role_permissions.role_id",
        "a table defined differently: auth_role_permissions"
      ]
    ]
  ] as const) {
    test(`a definition it does not make is refused: ${name}`, async () => {
      const parent = tempDir()
      const why = await refusal(await editedBackup(good, ...statements), parent)
      expect(why).toStartWith("The database holds what LocalBase does not make, so it was changed by something else: ")
      for (const want of says) expect(why).toContain(want)
      expect(leftovers(parent)).toEqual([])
    })
  }

  // Whitespace in a definition isn't a difference: SQLite keeps a statement as it was written.
  test("a definition differing only in whitespace is restored", async () => {
    const crafted = await editedBackup(
      good,
      "PRAGMA writable_schema=ON",
      "UPDATE sqlite_master SET sql = replace(replace(sql, '`id` text PRIMARY KEY', '`id`   text\n\tPRIMARY KEY'), '`name` text', '`name`  text') WHERE name = 'api_keys'"
    )
    await restore(crafted, join(tempDir(), "target"), false)
  })

  // Go's own tables are added on open, so a backup from before one lacks it. One that's there is compared.
  test("a Go table defined differently is refused", async () => {
    const parent = tempDir()
    const crafted = await editedBackup(
      good,
      "PRAGMA writable_schema=ON",
      "UPDATE sqlite_master SET sql = rtrim(rtrim(sql), ')') || ', CHECK (value != ''off''))' WHERE name = 'go_settings'"
    )
    expect(await refusal(crafted, parent)).toContain("a table defined differently: go_settings")
    expect(leftovers(parent)).toEqual([])
  })

  // The migration journal's table is made by TypeScript's migrator too, and isn't compared.
  test("the migration journal is left as it was made", async () => {
    const crafted = await editedBackup(
      good,
      "PRAGMA writable_schema=ON",
      "UPDATE sqlite_master SET sql = replace(sql, 'SERIAL PRIMARY KEY', 'SERIAL PRIMARY KEY /* as another migrator wrote it */') WHERE name = '__drizzle_migrations'"
    )
    await restore(crafted, join(tempDir(), "target"), false)
  })
})

describe("foreign keys", () => {
  // A row pointing at something that isn't there can't come from LocalBase. A restore refuses it, and names
  // the table and how many rows, not what's in them.
  const marker = "planted-row-contents"
  for (const [name, table, row] of [
    [
      "a role's permissions",
      "auth_role_permissions",
      `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('${marker}', 'access:manage'), ('${marker}', 'keys:manage')`
    ],
    [
      "the default role",
      "auth_settings",
      `INSERT INTO auth_settings (id, default_role_id, updated_at) VALUES ('default', '${marker}', 'x') ON CONFLICT (id) DO UPDATE SET default_role_id = excluded.default_role_id`
    ],
    [
      "a subject's binding",
      "auth_subject_role_bindings",
      `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b', '${marker}', 'https://id.example.com', 's')`
    ],
    [
      "an email's binding",
      "auth_email_role_bindings",
      `INSERT INTO auth_email_role_bindings (id, role_id, email) VALUES ('b', '${marker}', 'a@example.com')`
    ],
    [
      "a domain's binding",
      "auth_domain_role_bindings",
      `INSERT INTO auth_domain_role_bindings (id, role_id, domain) VALUES ('b', '${marker}', 'example.com')`
    ],
    [
      "a person's role",
      "auth_user_roles",
      `INSERT INTO auth_user_roles (user_id, role_id) VALUES ('user-1', '${marker}')`
    ]
  ] as const) {
    test(`a row pointing at nothing is refused: ${name}`, async () => {
      const why = await refusal(await editedBackup(good, `PRAGMA foreign_keys=OFF`, row))
      expect(why).toContain(table)
      expect(why).not.toContain(marker)
    })
  }

  test("it says how many rows point at nothing", async () => {
    const why = await refusal(
      await editedBackup(
        good,
        `PRAGMA foreign_keys=OFF`,
        `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('ghost', 'access:manage'), ('ghost', 'keys:manage'), ('ghost', 'models:manage')`,
        `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b', 'ghost', 'https://id.example.com', 's')`
      )
    )
    expect(why).toContain("auth_role_permissions: 3")
    expect(why).toContain("auth_subject_role_bindings: 1")
  })

  // A table rebuilt without its foreign key would hold such rows with nothing to catch them.
  test("a table rebuilt without its foreign key is refused", async () => {
    const why = await refusal(
      await editedBackup(
        good,
        `PRAGMA foreign_keys=OFF`,
        `CREATE TABLE new_permissions (role_id text NOT NULL, permission text NOT NULL, PRIMARY KEY(role_id, permission))`,
        `INSERT INTO new_permissions SELECT * FROM auth_role_permissions`,
        `DROP TABLE auth_role_permissions`,
        `ALTER TABLE new_permissions RENAME TO auth_role_permissions`,
        `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('ghost', 'access:manage')`
      )
    )
    expect(why).toContain("auth_role_permissions.role_id")
  })

  // A check over a database that only LocalBase wrote finds nothing.
  test("a backup LocalBase made has no row pointing at nothing", async () => {
    for (const exclude of [false, true]) {
      const { r } = await newRoot(tempDir())
      ;(await ok(stage((await create(r, exclude)).output, join(tempDir(), "target"), false))).discard()
    }
  })

  // A role that's really there is left alone, with rows of its own, and the policy still has to pass.
  test("a real role is not a row pointing at nothing", async () => {
    const crafted = await editedBackup(
      good,
      `INSERT INTO auth_roles (id, name, description, created_at, updated_at) VALUES ('owner', 'owner', 'Owner', 'x', 'x')`,
      `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('owner', 'access:manage')`,
      `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b', 'owner', 'https://accounts.example.com', 's')`
    )
    ;(await ok(stage(crafted, join(tempDir(), "target"), false))).discard()
  })
})
