// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** People's tool servers in a backup and a restore, and roots from before there were any. */
import { expect, test } from "bun:test"
import { SCHEMA_VERSION } from "../../src/store/store.ts"
import * as Tools from "../../src/store/tools.ts"
import { cleanUpAfterAll, create, newRoot, onRootDB, read, reportOf, restored, withStore, works } from "./helpers.ts"

cleanUpAfterAll()

const ID = "0b6f7c1e-93a5-4b0e-8d55-0123456789ab"
const SECRET = "PLANTED_TOOL_SECRET"
const server = (id: string, address: string, own: number, secret: string) =>
  `INSERT INTO tool_servers (id, owner, name, address, own_network, header, secret, left_out, checked_at, created_at)
   VALUES ('${id}', 'me', 'Notes', '${address}', ${own}, '', '${secret}', 0, 'x', 'x')`
const TWO = [
  server(ID, "http://192.168.1.9/mcp", 1, SECRET),
  server(ID.replace("0b", "1b"), "https://tools.example/mcp", 0, "")
]
/** A database as LocalBase made it before there were tool servers. */
const OLDER = ["DROP TABLE tools", "DROP TABLE tool_servers", "UPDATE schema_version SET version = 1"]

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
  const kept = await withStore(r.db, (st) => Tools.toolServers(st.sql, "me", ID))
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
  expect([manifest.schema, SCHEMA_VERSION]).toEqual([1, 2])
})
