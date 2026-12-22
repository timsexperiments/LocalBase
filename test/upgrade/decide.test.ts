// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { MAX_ANSWER } from "../../src/localhttp/localhttp.ts"
import * as D from "../../src/upgrade/decide.ts"
import { ApplyError, SmokeFailed, UpgradeError } from "../../src/upgrade/upgrade.ts"
import { failure, run, tempDir } from "./helpers.ts"

test("classify gateway", () => {
  const binary = "/bin/local-base"
  const ok: D.GatewayFacts = {
    lockState: "active",
    ownerManaged: true,
    definitionInstalled: true,
    reachable: true,
    serviceProgram: binary,
    binary
  }
  expect(D.classifyGateway(ok)).toBe("managed")
  for (const lock of ["missing", "stale"]) expect(D.classifyGateway({ lockState: lock })).toBe("none")
  const stopped: D.GatewayFacts = { ...ok, lockState: "missing", enabled: true }
  expect(D.classifyGateway(stopped)).toBe("down")
  expect(D.classifyGateway({ ...stopped, enabled: false })).toBe("none")
  expect(D.classifyGateway({ ...stopped, serviceProgram: "/other/local-base" })).toBe("none")
  const cases: Record<string, [D.GatewayFacts, string]> = {
    foreground: [{ ...ok, ownerManaged: false }, "foreground"],
    "manager unreachable": [{ ...ok, reachable: false }, "cannot be reached"],
    "no service definition": [{ ...ok, definitionInstalled: false }, "cannot be reached"],
    "another binary": [{ ...ok, serviceProgram: "/other/local-base" }, "not this binary"],
    "an unreadable lock": [{ lockState: "invalid", lockDetail: "gateway owner record is invalid" }, "Cannot tell"],
    "a lock being set up": [{ lockState: "unknown" }, "Cannot tell"]
  }
  for (const [name, [facts, want]] of Object.entries(cases)) {
    const r = D.classifyGateway(facts)
    expect([name, r instanceof UpgradeError]).toEqual([name, true])
    const message = r instanceof UpgradeError ? r.message : ""
    expect(message).toContain(want)
    expect(message).toContain("Nothing was changed")
  }
  expect(D.classifyGateway({ lockState: "unknown" })).toEqual(
    new UpgradeError({
      message: "Cannot tell whether a gateway is running on this root: its lock could not be read. Nothing was changed."
    })
  )
})

const idle = Effect.succeed({ busy: false, detail: "" })
const busy = Effect.succeed({ busy: true, detail: "1 in flight, 0 queued, 0 detached runs" })

test("wait idle", async () => {
  await run(D.waitIdle(idle, 0, Effect.void))
  let err = await failure(D.waitIdle(busy, 0, Effect.void))
  for (const want of ["--wait", "--force", "1 in flight"]) expect(err.message).toContain(want)
  // Finishes in time: goes on.
  let left = 3
  let calls = 0
  const draining = Effect.sync(() => {
    calls++
    left--
    return { busy: left > 0, detail: "x" }
  })
  await run(D.waitIdle(draining, 60_000, Effect.void))
  expect(calls).toBe(3)
  // Does not: refuses, having cut nothing.
  err = await failure(D.waitIdle(busy, 1, Effect.sleep("2 millis")))
  expect(err.message).toContain("nothing was cut")
  // Cannot ask: it does not guess.
  err = await failure(D.waitIdle(Effect.fail(new Error("refused")), 0, Effect.void))
  expect(err.message).toContain("refused")
})

test("upgrade outcome", () => {
  expect(D.applyOutcome(undefined)).toBe("applied")
  expect(D.applyOutcome(new ApplyError({ message: "PLANTED", rolledBack: true }))).toBe("rolled-back")
  expect(D.applyOutcome(new SmokeFailed({ err: new Error("PLANTED") }))).toBe("smoke-failed")
  expect(D.applyOutcome(new ApplyError({ message: "PLANTED", rolledBack: false }))).toBe("failed")
  expect(D.applyOutcome(new Error("PLANTED"))).toBe("failed")
})

test("version for audit", () => {
  const cases: Record<string, string> = {
    "0.2.0": "0.2.0",
    "9.9.9": "9.9.9",
    "not a version": "unknown",
    "": "unknown",
    "0.2.0\nPLANTED": "unknown",
    ["9".repeat(100000)]: "unknown",
    "9223372036854775807.0.0": "9223372036854775807.0.0",
    "9223372036854775808.0.0": "unknown"
  }
  for (const [input, want] of Object.entries(cases)) expect(D.versionForAudit(input)).toBe(want)
})

// Reads what /_localbase/host answers, whatever that is, odd corners included.
test("parse activity", () => {
  const big = `{"pad":"${"x".repeat(2 << 20)}","host":{"activity":{"busy":true}}}`
  const head = `{"host":{"activity":{"busy":true}},"pad":"`
  const tail = `"}`
  const full = head + "x".repeat(MAX_ANSWER - head.length - tail.length) + tail
  const smallThenMore = `{"host":{"activity":{"busy":true}}} ` + " ".repeat(MAX_ANSWER)
  const idleDetail = "0 in flight, 0 queued, 0 detached runs"
  const cases: ReadonlyArray<[string, number, string, boolean, string, string]> = [
    [
      "busy, with work",
      200,
      `{"host":{"activity":{"busy":true,"runs":{"active":1},"llm":{"inFlight":2,"queued":1},"stt":{"inFlight":1},"video":{"queued":1}}}}`,
      true,
      "3 in flight, 2 queued, 1 detached runs",
      ""
    ],
    ["idle", 200, `{"host":{"activity":{"busy":false}}}`, false, idleDetail, ""],
    ["an empty object", 200, `{}`, false, idleDetail, ""],
    ["null", 200, `null`, false, "", "the gateway answered HTTP 200"],
    ["not a 200", 401, `{"host":{"activity":{"busy":false}}}`, false, "", "the gateway answered HTTP 401"],
    ["a redirect", 307, ``, false, "", "the gateway answered HTTP 307"],
    ["cut off", 200, `{"host":{"activity":`, false, "", "the gateway answered HTTP 200"],
    ["empty", 200, ``, false, "", "the gateway answered HTTP 200"],
    ["not JSON", 200, `<html>busy</html>`, false, "", "the gateway answered HTTP 200"],
    ["a wrong type", 200, `{"host":{"activity":{"busy":"yes"}}}`, false, "", "the gateway answered HTTP 200"],
    [
      "trailing bytes after the answer",
      200,
      `{"host":{"activity":{"busy":true}}} and more`,
      false,
      "",
      "the gateway answered HTTP 200"
    ],
    ["a 2 MiB answer", 200, big, false, "", "the gateway answered HTTP 200"],
    ["an answer of exactly MaxAnswer", 200, full, true, idleDetail, ""],
    ["a small answer with more than MaxAnswer after it", 200, smallThenMore, false, "", "the gateway answered HTTP 200"]
  ]
  for (const [name, status, body, wantBusy, detail, err] of cases) {
    const r = D.parseActivity(status, body)
    if (err !== "") expect([name, r instanceof UpgradeError ? r.message : r]).toEqual([name, err])
    else expect([name, r]).toEqual([name, { busy: wantBusy, detail }])
  }
})

test("read activity reads at most MaxAnswer", async () => {
  expect(await D.readActivity(new Response(`{"host":{"activity":{"busy":true}}}`))).toEqual({
    busy: true,
    detail: "0 in flight, 0 queued, 0 detached runs"
  })
  const r = await D.readActivity(new Response(`{}` + " ".repeat(MAX_ANSWER)))
  expect(r).toBeInstanceOf(UpgradeError)
})

test("check replaceable", async () => {
  const brew = await failure(D.checkReplaceable("/opt/homebrew/Cellar/local-base/1/bin/local-base"))
  expect(brew.message).toContain("brew upgrade")
  const dir = tempDir()
  await run(D.checkReplaceable(join(dir, "local-base"), { goos: "linux", goarch: "amd64" }))
  expect(fs.readdirSync(dir)).toEqual([])
  const locked = join(dir, "locked")
  fs.mkdirSync(locked, { mode: 0o500 })
  const err = await failure(D.checkReplaceable(join(locked, "local-base"), { goos: "linux", goarch: "amd64" }))
  expect(err.message).toContain("Cannot write")
  const none = await failure(D.checkReplaceable(join(dir, "local-base"), { goos: "windows", goarch: "amd64" }))
  expect(none.message).toBe("There are no releases for windows/amd64.")
})
