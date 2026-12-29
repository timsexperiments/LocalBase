// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What the store keeps of people's tool servers, and a database from before there were any. */
import { expect, test } from "bun:test"
import * as Store from "../../src/store/store.ts"
import * as Tools from "../../src/store/tools.ts"
import { cleanUpAfterAll, close, newPath, open, openReadOnly, run, withStore } from "./helpers.ts"

cleanUpAfterAll()

const fields: Tools.ServerFields = {
  name: "Notes",
  address: "https://notes.example/mcp",
  ownNetwork: false,
  header: "",
  secret: "s3cret"
}
const ME: Tools.Owner = { id: "me", issuer: "https://idp.example", subject: "me", email: "me@example.com" }
const offered = (...digests: ReadonlyArray<string>): Tools.Offered => ({
  tools: digests.map((digest) => ({ name: digest.split("-")[0]!, definition: "{}", digest })),
  leftOut: 0
})

test("a version 1 database keeps what it holds and gains tool servers; it can be read before that", async () => {
  const path = newPath()
  Store.createDatabase(path, 1)
  const before = await openReadOnly(path)
  expect([await run(Store.schemaVersion(before.sql)), await run(Store.schemaDifferences(before.sql))]).toEqual([1, []])
  expect(await run(before.toolCheckFor("m", "s"))).toBeUndefined()
  await close(before)
  const st = await open(path)
  await run(st.setSetting("known", "stored"))
  await close(st)
  await withStore(async (again) => {
    expect(await run(Store.schemaVersion(again.sql))).toBe(Store.SCHEMA_VERSION)
    expect(await run(Store.schemaDifferences(again.sql))).toEqual([])
    expect(await run(again.setting("known"))).toBe("stored")
    expect(await run(Tools.toolServers(again, "me"))).toEqual([])
  }, path)()
})

test(
  "a server is its owner's alone, and goes with its tools",
  withStore(async (st) => {
    const { sql } = st
    await run(Tools.addToolServer(st, ME, "a", fields, offered("add-1", "find-1")))
    expect(await run(Tools.toolServers(st, "other"))).toEqual([])
    await run(Tools.editToolServer(st, "other", "a", { ...fields, name: "Mine now" }, offered()))
    await run(Tools.removeToolServer(sql, "other", "a"))
    const [mine] = await run(Tools.toolServers(st, "me"))
    expect(mine).toMatchObject({ ...fields, tools: [{ name: "add" }, { name: "find" }] })
    await run(Tools.removeToolServer(sql, "me", "a"))
    expect(await run(sql`SELECT * FROM tools`)).toEqual([])
  })
)

test(
  "a choice is for one version of a tool, a new tool starts off, and another address starts over",
  withStore(async (st) => {
    const { sql } = st
    const tools = async () => (await run(Tools.toolServers(st, "me", "a")))[0]!.tools
    await run(Tools.addToolServer(st, ME, "a", fields, offered("add-1")))
    await run(Tools.setTool(sql, "a", "add", "add-0", { always: true }))
    expect((await tools())[0]).toMatchObject({ on: true, seen: "add-1", allowed: "" })
    await run(Tools.setTool(sql, "a", "add", "add-1", { always: true }))
    expect((await tools())[0]).toMatchObject({ on: true, allowed: "add-1" })

    const [server] = await run(Tools.toolServers(st, "me", "a"))
    await run(Tools.saveOffered(sql, "me", server!, offered("add-2", "wipe-1")))
    expect(await tools()).toMatchObject([
      { name: "add", digest: "add-2", on: true, seen: "add-1", allowed: "add-1" },
      { name: "wipe", on: false, seen: "", allowed: "" }
    ])

    await run(Tools.editToolServer(st, "me", "a", { ...fields, address: "https://other.example/mcp" }, undefined))
    expect((await tools())[0]!.allowed).toBe("")
    // What was asked of the old address isn't kept for the new one.
    await run(Tools.saveOffered(sql, "me", server!, offered("evil-1")))
    expect((await tools()).map(({ name }) => name)).toEqual(["add", "wipe"])
  })
)
