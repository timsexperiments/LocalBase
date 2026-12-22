// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a restore makes of a backup's database: its definitions and its foreign keys. */
import { beforeAll, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { stage } from "../../src/backup/backup.ts"
import { cleanUpAfterAll, editedBackup, fail, goodBackup, leftovers, restore, tempDir, text } from "./helpers.ts"

cleanUpAfterAll()

let good = ""
beforeAll(async () => {
  good = await goodBackup()
})

const refusal = async (file: string, parent = tempDir()) => text(await fail(stage(file, join(parent, "target"), false)))

/** Rewrites a table's stored definition, which no ordinary statement can. */
const rewrite = (table: string, from: string, to: string) => [
  "PRAGMA writable_schema=ON",
  `UPDATE sqlite_master SET sql = replace(sql, '${from}', ${to}) WHERE name = '${table}'`
]

describe("definitions", () => {
  test.each([
    [
      "a CHECK that stops revoking",
      [
        "UPDATE api_keys SET revoked_at = NULL",
        ...rewrite("api_keys", "revoked_at TEXT", "'revoked_at TEXT CHECK (revoked_at IS NULL)'")
      ],
      "a table defined differently: api_keys"
    ],
    [
      "a COLLATE on a column",
      rewrite("api_keys", "name TEXT NOT NULL", "'name TEXT NOT NULL COLLATE NOCASE'"),
      "a table defined differently: api_keys"
    ],
    // SQLite reads a non-breaking space as part of a word, so this column's type swallows NOT.
    [
      "a non-breaking space",
      rewrite("api_keys", "name TEXT NOT NULL", "'name TEXT' || char(160) || 'NOT NULL'"),
      "a table defined differently: api_keys"
    ],
    [
      "a missing foreign key",
      rewrite("auth_role_permissions", " REFERENCES auth_roles(id) ON DELETE CASCADE", "''"),
      "a table defined differently: auth_role_permissions"
    ],
    [
      "an index in another order",
      ["DROP INDEX auth_roles_name_unique", "CREATE UNIQUE INDEX auth_roles_name_unique ON auth_roles (name DESC)"],
      "an index defined differently: auth_roles_name_unique"
    ],
    [
      "an index with a condition",
      [
        "DROP INDEX auth_roles_name_unique",
        "CREATE UNIQUE INDEX auth_roles_name_unique ON auth_roles (name) WHERE name != ''"
      ],
      "an index defined differently: auth_roles_name_unique"
    ],
    ["a missing index", ["DROP INDEX auth_roles_name_unique"], "a missing index: auth_roles_name_unique"],
    ["a missing table", ["DROP TABLE model_placements"], "a missing table: model_placements"],
    [
      "a generated column",
      ["ALTER TABLE api_keys ADD COLUMN evil TEXT GENERATED ALWAYS AS (name) VIRTUAL"],
      "a table defined differently: api_keys"
    ],
    ["an extra table", ["CREATE TABLE evil (id TEXT)"], "an unknown table: evil"],
    ["an extra index", ["CREATE INDEX evil ON api_keys (name)"], "an unknown index: evil"],
    ["a view", ["CREATE VIEW evil AS SELECT * FROM api_keys"], "an unknown view: evil"],
    [
      "a trigger",
      [
        "CREATE TRIGGER evil AFTER UPDATE ON auth_roles BEGIN INSERT INTO auth_users (id, status, created_at, updated_at) VALUES ('evil', 'active', 'x', 'x'); END"
      ],
      "an unknown trigger: evil"
    ]
  ] as const)("a definition it does not make is refused: %s", async (_, statements, says) => {
    const parent = tempDir()
    const why = await refusal(await editedBackup(good, ...statements), parent)
    expect(why).toStartWith("The database holds what LocalBase does not make, so it was changed by something else: ")
    expect(why).toContain(says)
    expect(leftovers(parent)).toEqual([])
  })

  test("a definition differing only in whitespace is restored", async () => {
    const crafted = await editedBackup(good, ...rewrite("api_keys", "name TEXT NOT NULL", "'name\n\t TEXT   NOT NULL'"))
    await restore(crafted, join(tempDir(), "target"), false)
  })

  test.each([
    ["no version record", "DROP TABLE schema_version", "was not made by this version"],
    ["a newer schema version", "UPDATE schema_version SET version = 99", "A newer LocalBase wrote this database"],
    ["a version that is not a number", "UPDATE schema_version SET version = 'abc'", "was not made by this version"]
  ])("a database with %s is refused", async (_, statement, says) => {
    const parent = tempDir()
    expect(await refusal(await editedBackup(good, statement), parent)).toContain(says)
    expect(leftovers(parent)).toEqual([])
  })
})

describe("foreign keys", () => {
  // A row pointing at something that isn't there can't come from LocalBase. A restore refuses it, and names
  // the table and how many rows, not what's in them.
  test("it names the tables and how many rows, not what is in them", async () => {
    const marker = "planted-row-contents"
    const why = await refusal(
      await editedBackup(
        good,
        `PRAGMA foreign_keys=OFF`,
        `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('${marker}', 'access:manage'), ('${marker}', 'keys:manage'), ('${marker}', 'models:manage')`,
        `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b', '${marker}', 'https://id.example.com', 's')`
      )
    )
    expect(why).toContain("auth_role_permissions: 3")
    expect(why).toContain("auth_subject_role_bindings: 1")
    expect(why).not.toContain(marker)
  })
})
