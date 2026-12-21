// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// Formatting details of cmd/localbase that Go gets from its standard library: %g (smoke.go),
// strconv.Atoi (usage.go), a body cut at 300 bytes (smoke.go errorReason), a json.RawMessage
// compacted when it is marshalled (logs.go), and os.Stdout.Write's error ending logs --follow.
import { describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { appendFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { Writable } from "node:stream"
import { compactJSON, StdoutWriteError, writeOut } from "../../src/cmd/logs.ts"
import { errorReason, goG } from "../../src/cmd/smoke.ts"
import { configuredRoot, roomyHost, runApp, sandbox } from "./harness.ts"

const box = sandbox()

describe("goG (%g)", () => {
  test.each([
    [30, "30"],
    [0.5, "0.5"],
    [100000, "100000"],
    [123456.7, "123456.7"],
    [1000000, "1e+06"],
    [1234567.5, "1.2345675e+06"],
    [1e21, "1e+21"],
    [0.0001, "0.0001"],
    [0.00001, "1e-05"],
    [0, "0"]
  ])("%p is %p", (n, want) => {
    expect(goG(n)).toBe(want)
  })
})

describe("errorReason", () => {
  test("a body is cut at 300 bytes, not 300 characters", () => {
    const body = "é".repeat(200) // 400 bytes
    const got = errorReason(500, body)
    expect(new TextEncoder().encode(got.slice("HTTP 500: ".length)).length).toBe(300)
    // 301 bytes splits a character: Go keeps half of it, which reads as U+FFFD.
    const odd = errorReason(500, "x" + "é".repeat(200))
    expect(odd.endsWith("�")).toBe(true)
  })

  test("an error envelope gives its message and code", () => {
    expect(errorReason(409, `{"error":{"message":"busy","code":"model_busy"}}`)).toBe("HTTP 409: busy (model_busy)")
    expect(errorReason(502, "")).toBe("HTTP 502")
  })
})

test("compactJSON drops whitespace outside strings only", () => {
  expect(compactJSON(`{ "a" : [1, 2],\n\t"b": "x y \\" z" }`)).toBe(`{"a":[1,2],"b":"x y \\" z"}`)
})

test("a refused stdout write says so as Go's does", () => {
  expect(new StdoutWriteError({ cause: Object.assign(new Error("EPIPE"), { code: "EPIPE" }) }).message).toBe(
    "write /dev/stdout: broken pipe"
  )
})

test("usage retention: a number past Go's int is not a whole number", async () => {
  const root = box.path()
  const r = await runApp(["--root", root, "usage", "retention", "99999999999999999999"])
  expect(r.code).toBe(2)
  expect(r.out).toContain("days: expected a whole number")
  const inRange = await runApp(["--root", root, "usage", "retention", "9223372036854775807"])
  expect(inRange.code).toBe(2)
  expect(inRange.out).toContain("retention must be from 1 to 365 days")
})

test("logs --json writes a stored line compacted, as Go's RawMessage is", async () => {
  const root = await configuredRoot(box.path(), roomyHost())
  mkdirSync(join(root, "logs"), { recursive: true, mode: 0o700 })
  const event = {
    schemaVersion: 2,
    id: "0b7c4a62-0f3b-4f6f-9d0e-6a8a1d2c3e4f",
    timestamp: "2026-01-02T03:04:05.000Z",
    severity: "info",
    eventName: "gateway.test",
    category: "gateway",
    component: "gateway",
    runtime: "gateway",
    message: "spaced  out"
  }
  appendFileSync(join(root, "logs", "events.jsonl"), JSON.stringify(event, null, 1).replace(/\n/g, " ") + "\n", {
    mode: 0o600
  })
  const r = await runApp(["--root", root, "--json", "logs"])
  expect(r.code).toBe(0)
  expect(r.stdout).toContain(JSON.stringify(event))
})

test("a follow ends with the error of a write that failed", async () => {
  const closed = new Writable({
    write: (_chunk, _encoding, done) => done(Object.assign(new Error("EPIPE: broken pipe, write"), { code: "EPIPE" }))
  })
  const exit = await Effect.runPromiseExit(writeOut(closed, "x\n"))
  expect(Exit.isFailure(exit) && String(exit.cause)).toContain("write /dev/stdout: broken pipe")
  const taken: Array<string> = []
  const open = new Writable({
    write: (chunk: Buffer, _encoding, done) => {
      taken.push(chunk.toString())
      done()
    }
  })
  await Effect.runPromise(writeOut(open, "y\n"))
  expect(taken).toEqual(["y\n"])
  const throwing = {
    write: () => {
      throw new Error("closed")
    }
  }
  expect(Exit.isFailure(await Effect.runPromiseExit(writeOut(throwing, "z\n")))).toBe(true)
})
