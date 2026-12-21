// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/catalog/scheduler_test.go. */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { join } from "node:path"
import { Catalog } from "../../src/catalog/catalog.ts"
import { FEED_URL_ENV } from "../../src/catalog/feed.ts"
import { feedUrlForDiagnostics, makeFeedCheck } from "../../src/catalog/scheduler.ts"
import { Group } from "../../src/obs/handler.ts"
import { run, tempDir } from "./helpers.ts"

test.each([
  ["https://user:pw@feed.example.com/c.json?token=x#frag", "https://feed.example.com/c.json"],
  ["https://feed.example.com", "https://feed.example.com/"],
  ["not a url", "<invalid>"],
  ["", "<invalid>"]
])("TestFeedURLForDiagnostics %j", (raw, want) => {
  expect(feedUrlForDiagnostics(raw)).toBe(want)
})

// The scheduler checks the feed once as it starts; a check that fails says so, with the feed's
// address scrubbed of its query; the same failure again says nothing.
test("TestStartFeedSchedulerSaysAFailedCheck", async () => {
  const root = join(tempDir(), "root")
  const check = makeFeedCheck(root, new Catalog())
  const env = { [FEED_URL_ENV]: "https://127.0.0.1:1/feed.json?token=x" } // unreachable; a query to scrub
  const { logs } = await run(Effect.andThen(check, check), env)
  expect(logs.length).toBe(1)
  const [line] = logs
  expect(line?.level).toBe("Warn")
  expect(line?.message).toEqual(["The remote catalog feed could not be refreshed; the last good copy stays in use."])
  expect(line?.annotations["event"]).toBe("catalog_feed.refresh_failed")
  const attributes = line?.annotations["attributes"]
  expect(attributes).toBeInstanceOf(Group)
  const attrs = attributes instanceof Group ? Object.fromEntries(attributes.attrs) : {}
  expect(attrs["url"]).toBe("https://127.0.0.1:1/feed.json")
  expect(String(attrs["error"])).toStartWith("Could not reach the feed (")
  expect(JSON.stringify(logs)).not.toContain("token=x")
})
