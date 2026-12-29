// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** People's tool servers in a backup and a restore, and roots from before there were any. */
import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { SCHEMA_VERSION } from "../../src/store/store.ts"
import * as Tools from "../../src/store/tools.ts"
import {
  cleanUpAfterAll,
  create,
  KEPT_KEY,
  newRoot,
  onRootDB,
  read,
  reportOf,
  restored,
  withStore,
  works
} from "./helpers.ts"
import { HEAVY_WORK_MS } from "../timeouts.ts"

setDefaultTimeout(HEAVY_WORK_MS)

cleanUpAfterAll()

const ID = "0b6f7c1e-93a5-4b0e-8d55-0123456789ab"
const SECRET = "PLANTED_TOOL_SECRET"
const server = (id: string, address: string, own: number, secret: string, owner = "me", email = "") =>
  `INSERT INTO tool_servers
     (id, owner, issuer, subject, email, name, address, own_network, header, secret, left_out, checked_at, created_at)
   VALUES ('${id}', '${owner}', '', '', '${email}', 'Notes', '${address}', ${own}, '', '${secret}', 0, 'x', 'x')`
const TWO = [
  server(ID, "http://192.168.1.9/mcp", 1, SECRET),
  server(ID.replace("0b", "1b"), "https://tools.example/mcp", 0, "")
]
/** A database as LocalBase made it before there were tool servers. */
const OLDER = [
  "DROP TABLE api_key_makers",
  "DROP TABLE model_tool_checks",
  "DROP TABLE secret_storage",
  "DROP TABLE tools",
  "DROP TABLE tool_servers",
  "UPDATE schema_version SET version = 1"
]

test("a tool server's secret is named in a backup, and left out of one without secrets", async () => {
  const { r } = await newRoot()
  await onRootDB(r.db, ...TWO)
  const name = `tool server secret (${ID})`
  const bytes = async (file: string) => (await read(file)).map((e) => Buffer.from(e.body).toString("latin1")).join("\n")
  const whole = await create(r, false)
  expect(whole.manifest.secretNames).toContain(name)
  expect(await bytes(whole.output)).toContain(SECRET)
  const bare = await create(r, true)
  expect(await bytes(bare.output)).not.toContain(SECRET)
  expect(bare.manifest.secretsRemoved.filter((s) => s.name === name)).toMatchObject([
    { restore: "its owner edits the tool server under Tools in the web interface" }
  ])
  // The root keeps its own.
  const kept = await withStore(r.db, (st) => Tools.toolServers(st, "me", ID))
  expect(kept[0]!.secret).toBe(SECRET)
})

test("a restore names every place tools reach before anything is restored, and never a secret", async () => {
  const report = await reportOf({ onto: "a new root", file: TWO })
  expect(JSON.stringify(report)).not.toContain(SECRET)
  expect(Object.values(report).flat()).toEqual(
    expect.arrayContaining([
      { name: "tool server on this network, sent a secret", value: "http://192.168.1.9/mcp" },
      { name: "tool server on the internet", value: "https://tools.example/mcp" }
    ])
  )
})

test("a backup from before there were tool servers restores, over its root and onto a new one", async () => {
  for (const onto of ["its root", "a new root"] as const) {
    const { db, secret } = await restored({ onto, file: OLDER })
    expect(await works(db, secret)).toBe(true)
    expect(await withStore(db, (st) => Tools.hasToolServers(st.sql, "me"))).toBe(false)
  }
})

test("a root that an older version last opened is backed up as it is", async () => {
  const { r } = await newRoot()
  await onRootDB(r.db, ...OLDER)
  const { manifest } = await create(r, true)
  expect([manifest.schema, SCHEMA_VERSION]).toEqual([1, 5])
})

describe("a restore doesn't bring back the tool servers of a key or a person that stays out", () => {
  const email = "gone@example.com"
  const both = [
    // Only a policy keeps a removed person out.
    `INSERT INTO auth_roles (id, name, description, created_at, updated_at) VALUES ('boss', 'boss', 'x', 'x', 'x')`,
    `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('boss', 'access:manage')`,
    `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b', 'boss', 'https://idp.example', 'boss')`,
    `INSERT INTO auth_settings (id, updated_at) VALUES ('default', 'x')`,
    `INSERT INTO auth_user_emails (user_id, email) VALUES ('user-1', '${email}')`,
    server("key", "https://key.example/mcp", 0, SECRET, `api-key:${KEPT_KEY}`),
    server("person", "https://person.example/mcp", 0, SECRET, "p", email),
    server("other", "https://other.example/mcp", 0, SECRET)
  ]
  const servers = (db: string) =>
    withStore(db, (st) => st.sql<{ id: string }>`SELECT id FROM tool_servers ORDER BY id`).then((r) =>
      r.map((s) => s.id)
    )
  const revoked = `UPDATE api_keys SET revoked_at = '2001-01-01T00:00:00.000Z' WHERE id = '${KEPT_KEY}'`
  const removed = "UPDATE auth_users SET status = 'removed' WHERE id = 'user-1'"
  test("neither does", async () => {
    expect(await servers((await restored({ both })).db)).toEqual(["key", "other", "person"])
  })
  test("the key does", async () => {
    expect(await servers((await restored({ both, root: [revoked] })).db)).toEqual(["other", "person"])
  })
  test("the person does", async () => {
    expect(await servers((await restored({ both, root: [removed] })).db)).toEqual(["key", "other"])
  })
  test("the key is brought back", async () => {
    expect(await servers((await restored({ both, root: [revoked], bringBack: [KEPT_KEY] })).db)).toContain("key")
  })
})
