// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/obs: diagnostics_test.go, diagnostics_identity_test.go; and the event a handler writes
import { expect, test } from "bun:test"
import { Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { diagnosticsEvent } from "../../src/obs/diagnostics.ts"
import { attribute, boundedText, canonicalRoute, REDACTED } from "../../src/obs/event.ts"
import { buildEvent, Group, LevelError, LevelInfo } from "../../src/obs/handler.ts"
import { marshalSorted } from "../../src/obs/json.ts"
import { goFixed1, human, matches, parseEvent } from "../../src/obs/read.ts"
import { REPO } from "../fixture.ts"

const diagnostics = (raw: string): string => {
  const r = diagnosticsEvent(raw)
  if (Result.isFailure(r)) throw new Error(r.failure.message)
  return JSON.stringify(r.success)
}

// TestEventsGolden replays tools/golden/logs.ts: the reader keeps exactly the lines TS's
// logEventSchema accepts, and a diagnostics bundle holds the same redacted event, byte for byte.
test("TestEventsGolden", () => {
  const cases: Array<{ line: string; accepted: boolean; diagnostics: string }> = JSON.parse(
    fs.readFileSync(join(REPO, "internal/obs/testdata/events.json"), "utf8")
  )
  expect(cases.length).toBeGreaterThanOrEqual(40)
  for (const c of cases) {
    const e = parseEvent(c.line)
    expect({ line: c.line, accepted: e !== undefined }).toEqual({ line: c.line, accepted: c.accepted })
    if (e === undefined) continue
    expect(diagnostics(e.raw)).toBe(c.diagnostics)
  }
})

// Counts are metrics even when their names look like content; only a non-negative number gets
// through, so text under those names stays redacted.
test("TestMetricAttributes", () => {
  for (const key of ["input_chars", "output_bytes", "prompt_tokens"]) {
    expect(attribute(key, 256)).toEqual([key, 256])
    expect(attribute(key, "the secret text")?.[1]).toBe(REDACTED)
    expect(attribute(key, -1)?.[1]).toBe(REDACTED)
  }
  for (const key of ["input", "input_text", "output", "output_text", "prompt"]) {
    expect(attribute(key, 256)?.[1]).toBe(REDACTED)
  }
})

const base = (extra: Record<string, unknown>) =>
  JSON.stringify({
    schemaVersion: 2,
    id: "x",
    timestamp: "t",
    severity: "info",
    eventName: "e",
    category: "c",
    component: "g",
    runtime: "r",
    message: "m",
    ...extra
  })

// A bundle exists to be shared, so it doesn't say who it came from.
test("TestABundleSaysNothingOfWhoItCameFrom", () => {
  const name = "planted-person"
  const address = "planted@example.com"
  const home = "/Users/" + name + "/.local/share/local-base"
  const cases: Array<[string, Record<string, unknown>]> = [
    ["the root", { attributes: { root: home } }],
    ["a key's name, in capitals", { attributes: { AUTH_PRINCIPAL_NAME: name } }],
    ["a key's name", { attributes: { auth_principal_name: name } }],
    ["a key's id", { attributes: { auth_principal_id: name } }],
    ["who acted", { attributes: { actor_id: name } }],
    ["what they acted on", { attributes: { target_id: name } }],
    ["an address", { attributes: { email: address } }],
    ["a path in the message", { message: "Could not open " + home + "/gateway.db: no such file." }],
    ["a path in the error", { error: { message: "open " + home + ": denied" } }],
    ["a path in an attribute", { attributes: { detail: "stat " + home } }],
    ["a Linux home", { message: "open /home/" + name + "/x: denied" }],
    ["an address in the message", { message: "The mail server refused " + address + "." }],
    ["an address in the error", { error: { message: "550 no such user " + address } }],
    ["an address in an attribute", { attributes: { detail: "to " + address } }]
  ]
  for (const [what, extra] of cases) {
    const got = diagnostics(base(extra))
    expect({ what, leaks: got.includes(name) || got.includes(address) }).toEqual({ what, leaks: false })
  }
})

// What makes a bundle useful stays: the event, the model, the status, and which file it was.
test("TestABundleKeepsWhatHelps", () => {
  const raw = `{"schemaVersion":2,"id":"x","timestamp":"t","severity":"error","eventName":"runtime.exited","category":"c","component":"g","runtime":"r",
		"message":"Could not open /Users/someone/.local/share/local-base/gateway.db: no such file.",
		"error":{"message":"exit status 1"},
		"attributes":{"model_id":"qwen","status":503,"auth_outcome":"authenticated","auth_source":"stored_key","detail":"/opt/local-base/x"}}`
  const got = diagnostics(raw)
  for (const want of [
    "runtime.exited",
    "qwen",
    "503",
    "authenticated",
    "stored_key",
    "gateway.db: no such file",
    "exit status 1",
    "/opt/local-base/x"
  ]) {
    expect(got).toContain(want)
  }
})

// The line a handler writes is Go's json.Marshal of the event map: keys sorted, HTML escaped, and
// it reads back as a valid event.
test("an event is written as Go writes it", () => {
  const time = new Date("2026-10-20T10:00:00.5Z")
  const { event } = buildEvent({
    time,
    level: LevelError,
    message: "Backend <exited> & gone",
    attrs: [
      ["event", "Runtime.Exited"],
      ["component", "llama.server"],
      ["request_id", "req-1"],
      ["error", new Error("exit status 1")],
      ["error_type", "ExitError"],
      ["model_id", "qwen"],
      ["api_key", "lb_abcdefghijklmnop"],
      ["prompt_tokens", 12],
      ["nested", new Group([["inner", true]])],
      ["http", { method: "GET", path: "/app/settings", status: 200, durationMs: 1.5 }]
    ]
  })
  const line = marshalSorted({ ...event, id: "0b7c4a62-0f3b-4f6f-9d0e-6a8a1d2c3e4f" })
  expect(line).toBe(
    `{"attributes":{"api_key":"[REDACTED]","inner":true,"model_id":"qwen","prompt_tokens":12,"ui_route":"/app/settings"},` +
      `"category":"runtime","component":"llama-server","error":{"message":"exit status 1","type":"ExitError"},` +
      `"eventName":"runtime.exited","http":{"durationMs":1.5,"method":"GET","path":"/app","status":200},` +
      `"id":"0b7c4a62-0f3b-4f6f-9d0e-6a8a1d2c3e4f","message":"Backend \\u003cexited\\u003e \\u0026 gone",` +
      `"requestId":"req-1","runtime":"gateway","schemaVersion":2,"severity":"error","timestamp":"2026-10-20T10:00:00.500Z"}`
  )
  expect(parseEvent(line)).toBeDefined()
})

test("an empty message and unknown fields fall back as Go's do", () => {
  const { event } = buildEvent({
    time: new Date(0),
    level: LevelInfo - 4,
    message: "",
    attrs: [
      ["category", "nope"],
      ["runtime", "kokoro"],
      ["request_id", "has a space"]
    ]
  })
  expect(event["message"]).toBe("Unknown error")
  expect(event["severity"]).toBe("debug")
  expect(event["category"]).toBe("gateway")
  expect(event["runtime"]).toBe("gateway")
  expect(event["eventName"]).toBe("localbase.event")
  expect(event["requestId"]).toBeUndefined()
})

test("canonicalRoute and boundedText", () => {
  expect(canonicalRoute("/_localbase/backends")).toEqual({
    route: "/_localbase/model-management",
    uiPage: "/_localbase/backends"
  })
  expect(canonicalRoute("/app/static/x.css")).toEqual({ route: "/app/assets/{asset}", uiPage: "" })
  expect(canonicalRoute("/nope")).toEqual({ route: "unmatched-route", uiPage: "" })
  expect(boundedText("Authorization: Bearer abcdefghijklmnop", 2048)).toBe("Authorization=[REDACTED] [REDACTED]")
  expect(boundedText("x".repeat(10), 5)).toBe("xxxx…")
})

test("review: a line is read as Go's decoder reads it", () => {
  const line = (over: Record<string, string>) => {
    const base: Record<string, string> = {
      schemaVersion: "2",
      id: '"0b7c4a62-0f3b-4f6f-9d0e-6a8a1d2c3e4f"',
      timestamp: '"2024-02-30T00:00:00Z"',
      severity: '"info"',
      eventName: '"http.request"',
      category: '"http"',
      component: '"gateway"',
      runtime: '"gateway"',
      message: '"ok"',
      http: '{"method":"GET","path":"/v1/models","status":200,"durationMs":12.25}',
      ...over
    }
    return (
      "{" +
      Object.entries(base)
        .map(([k, v]) => `"${k}":${v}`)
        .join(",") +
      "}"
    )
  }
  // schemaVersion is an int to Go: 2.0 and 2e0 fail the line.
  expect(parseEvent(line({ schemaVersion: "2.0" }))).toBeUndefined()
  expect(parseEvent(line({ schemaVersion: "2e0" }))).toBeUndefined()
  const e = parseEvent(line({}))
  if (e === undefined) throw new Error("not an event")
  // fmt's %.1f rounds the tie 12.25 to even.
  expect(human(e)).toBe("2024-02-30T00:00:00Z INFO gateway ok GET /v1/models 200 12.2ms")
  // time.Parse has no February 30th, so --since drops it; March 1st passes.
  const since = new Date("2024-01-01T00:00:00Z")
  expect(matches({ since }, e)).toBe(false)
  const march = parseEvent(line({ timestamp: '"2024-03-01T00:00:00Z"' }))
  expect(march !== undefined && matches({ since }, march)).toBe(true)
  const leap = parseEvent(line({ timestamp: '"2024-02-29T23:00:00-05:00"' }))
  expect(leap !== undefined && matches({ since }, leap)).toBe(true)
  const notLeap = parseEvent(line({ timestamp: '"2023-02-29T00:00:00Z"' }))
  expect(notLeap !== undefined && matches({ since: new Date(0) }, notLeap)).toBe(false)
})

test.each([
  [0.25, "0.2"],
  [0.75, "0.8"],
  [1.25, "1.2"],
  [2.5, "2.5"],
  [0.05, "0.1"],
  [1.15, "1.1"],
  [0.35, "0.3"],
  [-0.25, "-0.2"],
  [-0, "-0.0"],
  [-0.01, "-0.0"],
  [2251799813685247.25, "2251799813685247.2"],
  [1e21, "1000000000000000000000.0"],
  [1.2345678901234568e23, "123456789012345685803008.0"]
])("goFixed1(%p) is fmt's %%.1f", (x, want) => {
  expect(goFixed1(x)).toBe(want)
})
