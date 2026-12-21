// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/upgrade/check_test.go: the daily update check against a real store and a fake GitHub. */
import { expect, test } from "bun:test"
import { Effect, Exit, Logger, References, Scope } from "effect"
import * as Store from "../../src/store/store.ts"
import { Checker, ETAG_KEY, formatRFC3339, parseRFC3339 } from "../../src/upgrade/check.ts"
import { cleanUpAfterAll, newPath, open, run } from "../store/helpers.ts"
import { serveWith } from "./helpers.ts"

cleanUpAfterAll()

interface FakeAPI {
  readonly url: string
  requests: number
  status: number
  tag: string
  lastIfNoneMatch: string | undefined
}

const newFakeAPI = (): FakeAPI => {
  const f: FakeAPI = { url: "", requests: 0, status: 200, tag: "v9.9.9", lastIfNoneMatch: undefined }
  const url = serveWith((req) => {
    f.requests++
    const etag = req.headers.get("if-none-match") ?? ""
    f.lastIfNoneMatch = etag
    if (etag === `"e1"`) return new Response(null, { status: 304 })
    if (f.status !== 200) {
      return new Response(null, { status: f.status, headers: { ETag: `"e1"`, "X-RateLimit-Remaining": "0" } })
    }
    return new Response(JSON.stringify({ tag_name: f.tag, html_url: "https://example.test/r" }), {
      headers: { ETag: `"e1"` }
    })
  })
  return Object.assign(f, { url })
}

const newChecker = async (f: FakeAPI) => {
  const st: Store.Store = await open(newPath())
  const c = new Checker(st, { api: f.url, files: "" }, "0.2.0", true)
  let now = Date.UTC(2026, 10, 2, 12)
  c.now = () => new Date(now)
  return { c, st, advance: (ms: number) => (now += ms) }
}

const HOUR = 3_600_000

/** Log lines captured as "LEVEL event". */
const logged = async <A>(lines: Array<string>, e: Effect.Effect<A>): Promise<A> => {
  const logger = Logger.make(({ logLevel, fiber }) => {
    lines.push(`${logLevel.toUpperCase()} ${String(fiber.getRef(References.CurrentLogAnnotations)["event"])}`)
  })
  return run(e.pipe(Effect.provide(Logger.layer([logger]))))
}

// Off by default: nothing is asked, however long it runs.
test("off by default", async () => {
  const f = newFakeAPI()
  const { c } = await newChecker(f)
  c.firstWait = "1 millis"
  c.tick = "1 millis"
  expect(await run(c.enabled)).toBe(false)
  await run(
    Effect.scoped(
      Effect.gen(function* () {
        yield* c.start
        yield* Effect.sleep("30 millis")
      })
    )
  )
  expect(f.requests).toBe(0)
  const s = await run(c.read)
  expect([s.enabled, s.latest, s.checkedAt, s.updateAvailable]).toEqual([false, undefined, undefined, false])
})

test("schedule", async () => {
  const f = newFakeAPI()
  const { c, st, advance } = await newChecker(f)
  await run(c.setEnabled(true))
  // Turning it on does not itself ask.
  expect(f.requests).toBe(0)
  expect(await run(c.checkIfDue)).toBe(true)
  expect(f.requests).toBe(1)
  const s = await run(c.read)
  expect([s.enabled, s.latest, s.updateAvailable, s.url, s.checkedAt]).toEqual([
    true,
    "v9.9.9",
    true,
    "https://example.test/r",
    "2026-11-02T12:00:00Z"
  ])
  // Not again for 24 hours, including across a restart.
  advance(23 * HOUR)
  expect(await run(c.checkIfDue)).toBe(false)
  const again = new Checker(st, c.src, "0.2.0", true)
  again.now = c.now
  expect(await run(again.checkIfDue)).toBe(false)
  expect(f.requests).toBe(1)
  // A day later it asks, conditionally, and an unchanged answer stands.
  advance(2 * HOUR)
  expect(await run(c.checkIfDue)).toBe(true)
  expect(f.requests).toBe(2)
  expect(f.lastIfNoneMatch).toBe(`"e1"`)
  expect((await run(c.read)).latest).toBe("v9.9.9")
})

// A failure counts as the attempt, stays quiet, and blocks nothing.
test("a failure is quiet", async () => {
  const lines: Array<string> = []
  const f = newFakeAPI()
  const { c, st, advance } = await newChecker(f)
  await run(c.setEnabled(true))
  await logged(lines, c.checkIfDue)
  await run(st.setSetting(ETAG_KEY, "")) // so the next asks unconditionally
  advance(25 * HOUR)
  f.status = 403
  await logged(lines, c.checkIfDue)
  expect((await run(c.read)).latest).toBe("v9.9.9")
  expect(lines.filter((l) => l.endsWith("update.check-failed"))).toEqual(["INFO update.check-failed"])
  const before = f.requests
  advance(HOUR)
  expect(await run(c.checkIfDue)).toBe(false)
  expect(f.requests).toBe(before)
  // Start returns at once, and stopping it does too.
  c.firstWait = "1 hour"
  const begin = Date.now()
  await run(
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      yield* c.start.pipe(Scope.provide(scope))
      yield* Scope.close(scope, Exit.void)
    })
  )
  expect(Date.now() - begin).toBeLessThan(1000)
})

test("other tags are ignored", async () => {
  const f = newFakeAPI()
  const { c } = await newChecker(f)
  await run(c.setEnabled(true))
  f.tag = "kokoro-v0.0.2"
  expect(await run(c.checkIfDue)).toBe(true)
  const s = await run(c.read)
  expect([s.latest, s.updateAvailable]).toEqual([undefined, false])
})

test("a development build never checks", async () => {
  const f = newFakeAPI()
  const { c } = await newChecker(f)
  c.release = false
  await run(c.setEnabled(true))
  expect(await run(c.checkIfDue)).toBe(false)
  expect(f.requests).toBe(0)
})

// Turned off again, the stored answer stops being offered.
test("turned off", async () => {
  const f = newFakeAPI()
  const { c, advance } = await newChecker(f)
  await run(c.setEnabled(true))
  await run(c.checkIfDue)
  await run(c.setEnabled(false))
  expect((await run(c.read)).updateAvailable).toBe(false)
  advance(48 * HOUR)
  const before = f.requests
  expect(await run(c.checkIfDue)).toBe(false)
  expect(f.requests).toBe(before)
})

test("RFC 3339", () => {
  expect(formatRFC3339(new Date(Date.UTC(2026, 10, 2, 12, 0, 0, 999)))).toBe("2026-11-02T12:00:00Z")
  expect(parseRFC3339("2026-11-02T12:00:00Z")).toBe(Date.UTC(2026, 10, 2, 12))
  expect(parseRFC3339("2026-11-02T13:30:00.5+01:30")).toBe(Date.UTC(2026, 10, 2, 12, 0, 0, 500))
  for (const bad of ["", "2026-11-02", "2026-13-02T12:00:00Z", "2026-02-30T12:00:00Z", "2026-11-02 12:00:00Z"]) {
    expect(parseRFC3339(bad)).toBeUndefined()
  }
})
