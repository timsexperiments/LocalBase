// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/obs: audit_sink_test.go, audit_err_test.go
import { afterAll, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { Handler, LevelInfo, LevelWarn } from "../../src/obs/handler.ts"
import { snapshot } from "../../src/obs/read.ts"
import { ARCHIVES, ROTATE_BYTES, Sink } from "../../src/obs/sink.ts"
import { Captured, cleanup, count, info, read, runOk, tempDir } from "./helpers.ts"

afterAll(cleanup)

// What someone with authority did is kept apart from everything else that gets logged.
test("TestAuditEventsHaveAFileOfTheirOwn", () => {
  const dir = tempDir()
  const sink = Sink.openSync(dir)
  const log = new Handler(sink, LevelInfo)
  log.log(LevelInfo, "A change.", ["event", "audit.api-key-changed"], ["action", "create"])
  log.log(LevelWarn, "A request.", ["event", "http.request"])
  log.log(LevelInfo, "Not quite.", ["event", "auditing.something"])
  expect(sink.close()).toBeUndefined()
  const audit = read(join(dir, "audit.jsonl"))
  const events = read(join(dir, "events.jsonl"))
  expect(count(audit, "\n")).toBe(1)
  expect(audit).toContain("audit.api-key-changed")
  for (const want of ["audit.api-key-changed", "http.request", "auditing.something"]) expect(events).toContain(want)
  expect(fs.statSync(join(dir, "audit.jsonl")).mode & 0o777).toBe(0o600)
  // Closing the log closes this file too.
  expect(sink.audit?.f?.closed).toBe(true)
})

// However much else is written, an audit event stays, where the main log has moved on.
test("TestAuditEventsOutlastAFlood", () => {
  const root = tempDir()
  const dir = join(root, "logs")
  const sink = Sink.openSync(dir)
  try {
    info(
      sink,
      "A change.",
      ["event", "audit.api-key-changed"],
      ["category", "audit"],
      ["target_id", "the-one-that-matters"]
    )
    const line = new TextEncoder().encode("x".repeat(1023) + "\n")
    for (let i = 0; i < 70 << 10; i++) sink.writeLine(line) // more than the 60 MiB the main log keeps
    expect(read(join(dir, "audit.jsonl"))).toContain("the-one-that-matters")
    for (const m of fs.readdirSync(dir).filter((n) => n.startsWith("events") && n.endsWith(".jsonl"))) {
      expect(read(join(dir, m))).not.toContain("the-one-that-matters")
    }
    const events = runOk(snapshot(root, { audit: true }, 10))
    expect(events.length).toBe(1)
    expect(events[0]?.raw).toContain("the-one-that-matters")
    // The main log is still what plain reading gets.
    expect(runOk(snapshot(root, {}, 10)).length).toBe(0)
  } finally {
    sink.close()
  }
}, 60_000)

// The audit file rotates by itself, keeping as much as the main log does.
test("TestAuditFileRotates", () => {
  const dir = tempDir()
  const sink = Sink.openSync(dir)
  try {
    const line = new TextEncoder().encode("y".repeat(1023) + "\n")
    for (let i = 0; i < 90 << 10; i++) sink.writeAudit(line) // past what is kept
    const matches = fs.readdirSync(dir).filter((n) => n.startsWith("audit") && n.endsWith(".jsonl"))
    expect(matches.length).toBe(ARCHIVES + 1)
    expect(fs.statSync(join(dir, "audit.1.jsonl")).size).toBeLessThanOrEqual(ROTATE_BYTES)
    expect(fs.readdirSync(dir).filter((n) => /^events\..+\.jsonl$/.test(n))).toEqual([])
  } finally {
    sink.close()
  }
}, 60_000)

// A planted link isn't followed, as for the main log.
test("TestAuditFileRefusesALink", () => {
  const dir = tempDir()
  const target = join(tempDir(), "elsewhere")
  fs.writeFileSync(target, "", { mode: 0o600 })
  fs.symlinkSync(target, join(dir, "audit.jsonl"))
  const sink = Sink.openSync(dir)
  sink.complaints = new Captured()
  try {
    const h = new Handler(sink, LevelInfo)
    h.handle({ time: new Date(), level: LevelInfo, message: "x", attrs: [] })
    h.log(LevelInfo, "A change.", ["event", "audit.api-key-changed"])
    expect(read(target)).toBe("")
  } finally {
    sink.close()
  }
})

// AuditErr answers for the audit file alone: a warning that a record is missing has to be true.
describe("TestAuditErrIsAboutTheAuditFile", () => {
  const write = (s: Sink) => info(s, "x", ["event", "audit.test-changed"])

  test("the main log fails and the audit file doesn't", () => {
    const dir = tempDir()
    const s = Sink.openSync(dir)
    s.complaints = new Captured()
    try {
      s.f?.close() // writes to the main log now fail
      write(s)
      expect(s.auditErr()).toBeUndefined()
      expect(read(join(dir, "audit.jsonl")).length).toBeGreaterThan(0)
    } finally {
      s.close()
    }
  })

  test("the audit file can't be opened", () => {
    const dir = tempDir()
    fs.mkdirSync(join(dir, "audit.jsonl"), { mode: 0o700 })
    const s = Sink.openSync(dir)
    s.complaints = new Captured()
    try {
      write(s)
      expect(s.auditErr()).toBeDefined()
    } finally {
      s.close()
    }
  })

  test("the audit file fails on the write", () => {
    const s = Sink.openSync(tempDir())
    s.complaints = new Captured()
    try {
      write(s)
      expect(s.auditErr()).toBeUndefined()
      s.audit?.f?.close()
      write(s)
      expect(s.auditErr()).toBeDefined()
    } finally {
      s.close()
    }
  })
})

// AuditErr follows each write through rotation: a failure is reported, a later line that gets in
// clears it.
test("TestAuditErrFollowsTheRotatingWrite", () => {
  const s = Sink.openSync(tempDir())
  s.complaints = new Captured()
  try {
    const write = () => info(s, "x", ["event", "audit.test-changed"])
    write()
    expect(s.auditErr()).toBeUndefined()
    const a = s.audit
    if (a === undefined) throw new Error("no audit log")
    const real = a.write
    a.write = () => ({ n: 0, err: Object.assign(new Error("permission denied"), { code: "EACCES" }) })
    write()
    expect(s.auditErr()).toBeDefined()
    a.write = real
    write()
    expect(s.auditErr()).toBeUndefined()
  } finally {
    s.close()
  }
})
