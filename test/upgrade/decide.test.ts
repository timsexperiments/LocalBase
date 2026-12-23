// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What an upgrade decides before it changes anything: whose gateway runs, whether it's busy, and if the file can go. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { MAX_ANSWER } from "../../src/localhttp/localhttp.ts"
import * as D from "../../src/upgrade/decide.ts"
import { ApplyError, SmokeFailed, UpgradeError } from "../../src/upgrade/upgrade.ts"
import { failure, run, tempDir } from "./helpers.ts"

describe("the gateway on a root", () => {
  const binary = "/bin/local-base"
  const managed: D.GatewayFacts = {
    lockState: "active",
    ownerManaged: true,
    definitionInstalled: true,
    reachable: true,
    serviceProgram: binary,
    binary
  }

  test.each<[D.GatewayFacts, string]>([
    [managed, "managed"],
    [{ lockState: "missing" }, "none"],
    [{ lockState: "stale" }, "none"],
    [{ ...managed, lockState: "missing", enabled: true }, "down"],
    [{ ...managed, lockState: "missing", enabled: false }, "none"],
    [{ ...managed, lockState: "missing", enabled: true, serviceProgram: "/other/local-base" }, "none"]
  ])("with %p is %s", (facts, want) => {
    expect<unknown>(D.classifyGateway(facts)).toBe(want)
  })

  test.each<[string, D.GatewayFacts, string]>([
    ["runs in the foreground", { ...managed, ownerManaged: false }, "foreground"],
    ["has a manager that can't be reached", { ...managed, reachable: false }, "cannot be reached"],
    ["has no service definition", { ...managed, definitionInstalled: false }, "cannot be reached"],
    ["runs another binary", { ...managed, serviceProgram: "/other/local-base" }, "not this binary"],
    ["has an unreadable lock", { lockState: "invalid", lockDetail: "the owner record is invalid" }, "Cannot tell"],
    ["is only starting", { lockState: "unknown" }, "Cannot tell"]
  ])("that %s stops the upgrade", (_, facts, says) => {
    const refusal = D.classifyGateway(facts)
    expect(refusal).toBeInstanceOf(UpgradeError)
    expect(String(refusal)).toContain(says)
    expect(String(refusal)).toContain("Nothing was changed")
  })
})

describe("waiting for the gateway to finish its work", () => {
  const busy = { busy: true, detail: "1 in flight" }
  const answering = (...answers: Array<{ busy: boolean; detail: string }>) => {
    const asked = { times: 0 }
    const ask = Effect.sync(() => answers[Math.min(asked.times++, answers.length - 1)] ?? busy)
    return { asked, ask }
  }

  test("asks until it's idle", async () => {
    const { asked, ask } = answering(busy, busy, { busy: false, detail: "" })
    await run(D.waitIdle(ask, 60_000, Effect.void))
    expect(asked.times).toBe(3)
  })

  test.each([
    ["not asked to wait", answering(busy).ask, 0, /1 in flight.*--wait.*--force/s],
    ["past its limit", answering(busy).ask, 1, /nothing was cut/],
    ["unable to ask", Effect.fail(new Error("connection refused")), 0, /connection refused/]
  ])("stops the upgrade when %s", async (_, ask, limit, says) => {
    expect((await failure(D.waitIdle(ask, limit, Effect.sleep("2 millis")))).message).toMatch(says)
  })
})

describe("how busy a gateway says it is", () => {
  const BUSY = `{"host":{"activity":{"busy":true}}}`
  const IDLE = `{"host":{"activity":{"busy":false}}}`
  const NOTHING = "0 in flight, 0 queued, 0 detached runs"
  const work = { runs: { active: 1 }, llm: { inFlight: 2, queued: 1 }, stt: { inFlight: 1 }, video: { queued: 1 } }

  test.each([
    [
      "work",
      JSON.stringify({ host: { activity: { busy: true, ...work } } }),
      true,
      "3 in flight, 2 queued, 1 detached runs"
    ],
    ["no work", IDLE, false, NOTHING],
    ["nothing", "{}", false, NOTHING],
    ["as much as is read", BUSY + " ".repeat(MAX_ANSWER - BUSY.length), true, NOTHING]
  ])("with %s", async (_, body, isBusy, detail) => {
    expect(await D.readActivity(new Response(body))).toEqual({ busy: isBusy, detail })
  })

  test.each<[string, string, number]>([
    ["a refusal", IDLE, 401],
    ["a redirect", IDLE, 307],
    ["no JSON", "<html>busy</html>", 200],
    ["half an answer", `{"host":{"activity":`, 200],
    ["null", "null", 200],
    ["a wrong type", `{"host":{"activity":{"busy":"yes"}}}`, 200],
    ["more after it", IDLE + " and more", 200],
    ["more than is read", IDLE + " ".repeat(MAX_ANSWER), 200]
  ])("isn't taken from %s", async (_, body, status) => {
    const answer = await D.readActivity(new Response(body, { status }))
    expect(answer).toEqual(new UpgradeError({ message: `the gateway answered HTTP ${status}` }))
  })
})

test.each([
  [undefined, "applied"],
  [new ApplyError({ message: "PLANTED", rolledBack: true }), "rolled-back"],
  [new SmokeFailed({ err: new Error("PLANTED") }), "smoke-failed"],
  [new ApplyError({ message: "PLANTED", rolledBack: false }), "failed"],
  [new Error("PLANTED"), "failed"]
])("the audit log calls %p %s", (err, want) => {
  expect<string>(D.applyOutcome(err)).toBe(want)
})

test.each([
  ["0.2.0", "0.2.0"],
  ["9223372036854775807.0.0", "9223372036854775807.0.0"],
  ...["9223372036854775808.0.0", "not a version", "", "0.2.0\nPLANTED", "9".repeat(100_000)].map(
    (text) => [text, "unknown"] as const
  )
])("the audit log records a version only as one: %p", (text, want) => {
  expect(D.versionForAudit(text)).toBe(want)
})

describe("the installed file", () => {
  const LINUX = { goos: "linux", goarch: "amd64" }

  test("can be replaced where this user can write, and nothing is left from finding out", async () => {
    const dir = tempDir()
    await run(D.checkReplaceable(join(dir, "local-base"), LINUX))
    expect(fs.readdirSync(dir)).toEqual([])
  })

  test("can't be where they can't, under Homebrew, or on a platform with no releases", async () => {
    const locked = join(tempDir(), "locked")
    fs.mkdirSync(locked, { mode: 0o500 })
    const refused = async (...args: Parameters<typeof D.checkReplaceable>) =>
      (await failure(D.checkReplaceable(...args))).message
    expect(await refused(join(locked, "local-base"), LINUX)).toContain("Cannot write")
    expect(await refused("/opt/homebrew/Cellar/local-base/1/bin/local-base")).toContain("brew upgrade")
    expect(await refused(join(tempDir(), "local-base"), { goos: "windows", goarch: "amd64" })).toBe(
      "There are no releases for windows/amd64."
    )
  })
})
