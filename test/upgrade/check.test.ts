// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The daily update check, against a real store and a fake GitHub. */
import { expect, test } from "bun:test"
import { Effect, Logger, References } from "effect"
import { Checker, ETAG_KEY } from "../../src/upgrade/check.ts"
import { cleanUpAfterAll, newPath, open, run } from "../store/helpers.ts"
import { serveWith } from "./helpers.ts"

cleanUpAfterAll()

const HOUR = 3_600_000

/** A checker of version 0.2.0 on a new store, turned on unless said otherwise, and the GitHub it asks. */
const checking = async (enabled = true) => {
  const github = { status: 200, tag: "v9.9.9", asked: [] as Array<string | null> }
  const api = serveWith((req) => {
    const known = req.headers.get("if-none-match")
    github.asked.push(known)
    if (known === `"e1"`) return new Response(null, { status: 304 })
    const body = JSON.stringify({ tag_name: github.tag, html_url: "https://example.test/r" })
    return new Response(body, { status: github.status, headers: { ETag: `"e1"` } })
  })
  const st = await open(newPath())
  let now = Date.UTC(2026, 10, 2, 12)
  const make = () => {
    const c = new Checker(st, { api, files: "" }, "0.2.0", true)
    c.now = () => new Date(now)
    return c
  }
  const c = make()
  if (enabled) await run(c.setEnabled(true))
  return { github, st, c, make, later: (hours: number) => void (now += hours * HOUR) }
}

test("nothing is asked until someone turns it on, however long the gateway runs", async () => {
  const { github, c } = await checking(false)
  c.firstWait = "1 millis"
  c.tick = "1 millis"
  await run(Effect.scoped(Effect.andThen(c.start, Effect.sleep("30 millis"))))
  expect(github.asked).toEqual([])
  expect(await run(c.read)).toMatchObject({ enabled: false, latest: undefined, updateAvailable: false })
})

test("it asks once a day, a restart included, and then only for what changed", async () => {
  const { github, c, make, later } = await checking()
  expect(github.asked).toEqual([])
  expect(await run(c.checkIfDue)).toBe(true)
  const found = {
    enabled: true,
    latest: "v9.9.9",
    updateAvailable: true,
    url: "https://example.test/r",
    checkedAt: "2026-11-02T12:00:00Z"
  }
  expect(await run(c.read)).toMatchObject(found)
  later(23)
  expect([await run(c.checkIfDue), await run(make().checkIfDue)]).toEqual([false, false])
  later(2)
  expect(await run(c.checkIfDue)).toBe(true)
  expect(github.asked).toEqual([null, `"e1"`])
  expect((await run(c.read)).latest).toBe("v9.9.9")
})

test("a failure is noted quietly, keeps the last answer, and isn't tried again until the next day", async () => {
  const lines: Array<string> = []
  const logger = Logger.make(({ logLevel, fiber }) => {
    lines.push(`${logLevel} ${String(fiber.getRef(References.CurrentLogAnnotations)["event"])}`)
  })
  const { github, st, c, later } = await checking()
  await run(c.checkIfDue)
  await run(st.setSetting(ETAG_KEY, ""))
  later(25)
  github.status = 403
  await run(c.checkIfDue.pipe(Effect.provide(Logger.layer([logger]))))
  expect(lines).toEqual(["Info update.check-failed"])
  expect((await run(c.read)).latest).toBe("v9.9.9")
  later(1)
  expect(await run(c.checkIfDue)).toBe(false)
  expect(github.asked.length).toBe(2)
})

test("a tag that isn't a release of LocalBase is no update", async () => {
  const { github, c } = await checking()
  github.tag = "kokoro-v0.0.2"
  expect(await run(c.checkIfDue)).toBe(true)
  expect(await run(c.read)).toMatchObject({ latest: undefined, updateAvailable: false })
})

test("a development build never asks", async () => {
  const { github, c } = await checking()
  c.release = false
  expect([await run(c.checkIfDue), github.asked]).toEqual([false, []])
})

test("turned off again it asks no more, and stops offering what it found", async () => {
  const { github, c, later } = await checking()
  await run(c.checkIfDue)
  await run(c.setEnabled(false))
  later(48)
  expect([await run(c.checkIfDue), github.asked.length]).toEqual([false, 1])
  expect((await run(c.read)).updateAvailable).toBe(false)
})
