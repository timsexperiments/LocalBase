// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The search service and its key in a backup and a restore. */
import { expect, setDefaultTimeout, test } from "bun:test"
import { chosenService } from "../../src/websearch/chosen.ts"
import { PLAIN } from "../../src/websearch/known.ts"
import { setWebSearch } from "../../src/websearch/setup.ts"
import { cleanUpAfterAll, create, newRoot, read, reportOf, restored, withStore } from "./helpers.ts"
import { HEAVY_WORK_MS } from "../timeouts.ts"

setDefaultTimeout(HEAVY_WORK_MS)

cleanUpAfterAll()

const KEY = "PLANTED_SEARCH_KEY"
const ADDRESS = "https://search.example/api"
const SHAPE = { ...PLAIN, results_at: "results", url_field: "url" }
const kept = (key: string, value: string) =>
  `INSERT INTO settings (key, value, updated_at) VALUES ('${key}', '${value}', 'x')`
const OTHER = [
  kept("web-search.address", ADDRESS),
  kept("web-search.other", JSON.stringify(SHAPE)),
  kept("web-search.key", KEY),
  kept("web-search.count", "2999-01-01 9")
]
const SEARXNG = [kept("web-search.address", "http://192.168.1.20:8080")]
const chosen = (db: string) => withStore(db, chosenService)

test("the key is in a backup with secrets, and left out of one without, which says how to put it back", async () => {
  const { r } = await newRoot()
  await withStore(r.db, (st) => setWebSearch(st, { address: ADDRESS, shape: SHAPE, key: KEY }, true, undefined))
  const bytes = async (file: string) => (await read(file)).map((e) => Buffer.from(e.body).toString("latin1")).join("\n")
  const whole = await create(r, false)
  expect(whole.manifest.secretNames).toContain("search service key")
  expect(await bytes(whole.output)).toContain(KEY)
  const bare = await create(r, true)
  expect(await bytes(bare.output)).not.toContain(KEY)
  expect(bare.manifest.secretsRemoved.filter((s) => s.name === "search service key")).toMatchObject([
    { restore: "local-base web-search set --key-env <ENVIRONMENT_VARIABLE>" }
  ])
  expect((await chosen(r.db))?.key).toBe(KEY)
})

test("a restore says what gets the searches before anything is restored, and never the key", async () => {
  const report = await reportOf({ onto: "a new root", file: OTHER })
  expect(JSON.stringify(report)).not.toContain(KEY)
  expect(Object.values(report).flat()).toEqual(
    expect.arrayContaining([
      { name: "web-search.address", value: ADDRESS },
      { name: "web-search.service", value: "not SearXNG, sent a key" }
    ])
  )
})

test("a restored service works with its key, encrypted, and without the count of searches", async () => {
  const { db } = await restored({ onto: "a new root", file: OTHER })
  expect(await chosen(db)).toEqual({ address: ADDRESS, shape: SHAPE, key: KEY })
  const rows = await withStore(db, (st) => st.sql`SELECT key, value FROM settings WHERE key LIKE 'web-search.%'`)
  expect(JSON.stringify(rows)).not.toContain(KEY)
  expect(JSON.stringify(rows)).not.toContain("2999")
})

test("a backup from before there were other services restores its SearXNG", async () => {
  const { db } = await restored({ onto: "a new root", file: SEARXNG })
  expect(await chosen(db)).toEqual({ address: "http://192.168.1.20:8080", shape: undefined, key: "" })
  const report = await reportOf({ onto: "a new root", file: SEARXNG })
  expect(JSON.stringify(report)).not.toContain("web-search.service")
})
