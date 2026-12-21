// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/obs: rootfiles_test.go, logs_char_test.go (the service stderr bound)
import { afterAll, expect, test } from "bun:test"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import {
  checkRootFiles,
  clearStartRefusal,
  logStartRefusal,
  recordStartRefusal,
  decodeStartRefusal,
  startRefusal
} from "../../src/obs/rootfiles.ts"
import { boundServiceStderr, inspectServiceStderr, MAX_SERVICE_STDERR, stderrPaths } from "../../src/obs/stderr.ts"
import { UnsafeFileError } from "../../src/safefile/safefile.ts"
import { cleanup, perm, read, runFail, runOk, tempDir, victim, victimUntouched, wantUnsafe } from "./helpers.ts"

afterAll(cleanup)

const stderrFixture = (bytes: number) => {
  const root = tempDir()
  const [active, archive] = stderrPaths(root)
  fs.mkdirSync(dirname(active), { recursive: true, mode: 0o700 })
  if (bytes >= 0) {
    const b = Buffer.alloc(bytes, "o")
    // Marks the two ends, to see which part survives.
    if (bytes > 8) {
      b.write("OLDEST__", 0)
      b.write("NEWEST__", bytes - 8)
    }
    fs.writeFileSync(active, b, { mode: 0o644 })
  }
  return { root, active, archive }
}

test("TestBoundServiceStderr", () => {
  // Nothing captured: nothing to do.
  let f = stderrFixture(-1)
  runOk(boundServiceStderr(f.root))
  expect(fs.existsSync(f.archive)).toBe(false)
  // At the limit: left alone.
  f = stderrFixture(MAX_SERVICE_STDERR)
  runOk(boundServiceStderr(f.root))
  expect(fs.statSync(f.active).size).toBe(MAX_SERVICE_STDERR)
  expect(fs.existsSync(f.archive)).toBe(false)
  // Over it: the newest 1 MiB moves to the private archive, and the active file empties, in place.
  f = stderrFixture(MAX_SERVICE_STDERR + 100)
  const before = fs.statSync(f.active)
  runOk(boundServiceStderr(f.root))
  const after = fs.statSync(f.active)
  expect(after.size).toBe(0)
  expect(after.ino).toBe(before.ino)
  let got = fs.readFileSync(f.archive)
  expect(got.length).toBe(MAX_SERVICE_STDERR)
  expect(got.subarray(got.length - 8).toString()).toBe("NEWEST__")
  expect(got.includes("OLDEST__")).toBe(false)
  expect(perm(f.archive)).toBe(0o600)
  // A later bound replaces the archive; only one is kept.
  fs.writeFileSync(f.active, Buffer.alloc(MAX_SERVICE_STDERR + 1, "n"))
  runOk(boundServiceStderr(f.root))
  got = fs.readFileSync(f.archive)
  expect(got.includes("NEWEST__")).toBe(false)
  expect(fs.readdirSync(dirname(f.active)).length).toBe(2)
})

test("TestInspectServiceStderr", () => {
  const { root, active, archive } = stderrFixture(-1)
  expect(inspectServiceStderr(root)).toBeUndefined()
  fs.writeFileSync(active, "", { mode: 0o600 })
  expect(inspectServiceStderr(root)).toBeUndefined()
  fs.writeFileSync(active, "private stderr text", { mode: 0o600 })
  const got = inspectServiceStderr(root)
  expect(got?.bytes).toBe(19)
  expect(got?.archiveBytes).toBe(0)
  expect(got?.path).toBe(active)
  expect(got?.modifiedAt).not.toBe("")
  fs.writeFileSync(archive, "old", { mode: 0o600 })
  fs.truncateSync(active, 0)
  const archived = inspectServiceStderr(root)
  expect(archived?.bytes).toBe(0)
  expect(archived?.archiveBytes).toBe(3)
  // A symlink is not a capture: never followed, and its size not reported.
  const target = join(tempDir(), "elsewhere")
  fs.writeFileSync(target, "not ours", { mode: 0o600 })
  fs.rmSync(active)
  fs.rmSync(archive)
  fs.symlinkSync(target, active)
  expect(inspectServiceStderr(root)).toBeUndefined()
})

test("TestBoundServiceStderrRefusesALink", () => {
  const root = tempDir()
  const [active, archive] = stderrPaths(root)
  fs.mkdirSync(dirname(active), { recursive: true, mode: 0o700 })
  const target = join(tempDir(), "victim")
  const big = "x".repeat(MAX_SERVICE_STDERR + 5)
  fs.writeFileSync(target, big, { mode: 0o644 })
  fs.symlinkSync(target, active)
  wantUnsafe(runFail(boundServiceStderr(root)), "symbolic link")
  expect(fs.statSync(target).size).toBe(big.length)
  expect(fs.existsSync(archive)).toBe(false)
})

test("TestCheckRootFiles", () => {
  const root = tempDir()
  for (const d of ["logs", "runs", "runtime"]) fs.mkdirSync(join(root, d), { mode: 0o700 })
  for (const f of [
    "logs/events.jsonl",
    "logs/events.1.jsonl",
    "logs/audit.jsonl",
    "logs/audit.1.jsonl",
    "logs/service-stderr.log",
    "runs/run_a.json",
    "runtime/model-operations.json"
  ]) {
    fs.writeFileSync(join(root, f), "x", { mode: 0o600 })
  }
  expect(runOk(checkRootFiles(root))).toEqual([])
  expect(runOk(checkRootFiles(tempDir()))).toEqual([])
  const v = victim()
  for (const rel of [
    "logs/events.jsonl",
    "logs/events.2.jsonl",
    "logs/audit.jsonl",
    "logs/audit.2.jsonl",
    "logs/service-stderr.log",
    "logs/service-stderr.log.1",
    "runs/run_a.json",
    "runtime/model-operations.json"
  ]) {
    const p = join(root, rel)
    fs.rmSync(p, { force: true })
    fs.symlinkSync(v.path, p)
  }
  const got = runOk(checkRootFiles(root))
  expect(got.length).toBe(8)
  for (const e of got) expect(e.problem).toContain("symbolic link")
  victimUntouched(v)
  // A linked directory is one problem, and nothing is read through it.
  const root2 = tempDir()
  fs.symlinkSync(tempDir(), join(root2, "logs"))
  const linked = runOk(checkRootFiles(root2))
  expect(linked.length).toBe(1)
  expect(linked[0]?.path.endsWith("logs")).toBe(true)
})

// Retries of the same cause log once; a new cause, or a clean start, resets it.
test("TestStartRefusalLoggedOncePerCause", () => {
  const root = tempDir()
  fs.mkdirSync(join(root, "runtime"), { recursive: true, mode: 0o700 })
  const now = new Date(Date.UTC(2026, 10, 2, 12, 0, 0))
  const a = UnsafeFileError.make(join(root, "runs", "run_a.json"), "it is a symbolic link")
  expect(runOk(recordStartRefusal(root, a, now))).toBe(true)
  for (let i = 0; i < 5; i++) expect(runOk(recordStartRefusal(root, a, new Date(now.getTime() + 60_000)))).toBe(false)
  expect(runOk(startRefusal(root))?.since).toBe("2026-11-02T12:00:00Z")
  expect(runOk(recordStartRefusal(root, UnsafeFileError.make(a.path, "it has another hard link"), now))).toBe(true)
  runOk(clearStartRefusal(root))
  expect(runOk(startRefusal(root))).toBeUndefined()
  expect(runOk(recordStartRefusal(root, a, now))).toBe(true)
  // With no runtime directory yet, it makes one.
  const fresh = tempDir()
  runOk(recordStartRefusal(fresh, a, now))
  expect(runOk(startRefusal(fresh))).toBeDefined()
  // A linked runtime directory can't be recorded through, and still counts as new.
  const linked = tempDir()
  const elsewhere = tempDir()
  fs.symlinkSync(elsewhere, join(linked, "runtime"))
  for (let i = 0; i < 2; i++) expect(runOk(recordStartRefusal(linked, a, now))).toBe(true)
  expect(fs.readdirSync(elsewhere)).toEqual([])
})

test("TestLogStartRefusal", () => {
  let root = tempDir()
  let logs = join(root, "logs")
  const cause = UnsafeFileError.make(join(root, "runs", "run_a.json"), "it is a symbolic link")
  runOk(logStartRefusal(root, logs, cause))
  const got = read(join(logs, "events.jsonl"))
  expect(got).toContain("gateway.start-refused")
  expect(got).toContain("run_a.json")
  // When the log is the unsafe file, nothing is written through it.
  const v = victim()
  root = tempDir()
  logs = join(root, "logs")
  fs.mkdirSync(logs, { mode: 0o700 })
  fs.symlinkSync(v.path, join(logs, "events.jsonl"))
  runOk(logStartRefusal(root, logs, UnsafeFileError.make(join(logs, "events.jsonl"), "it is a symbolic link")))
  victimUntouched(v)
})

// json.Unmarshal into Go's startRefusal struct.
test.each([
  [`{"path":5}`, undefined],
  [`[]`, undefined],
  [`"x"`, undefined],
  [`null`, { path: "", problem: "", since: "" }],
  [`{"Path":"a","PROBLEM":"b","ſince":"c"}`, { path: "a", problem: "b", since: "c" }],
  [`{"path":null,"problem":"x"}`, { path: "", problem: "x", since: "" }],
  [`{"sınce":"x"}`, { path: "", problem: "", since: "" }],
  [`{"path":"a","Path":"b"}`, { path: "b", problem: "", since: "" }],
  [`{"other":5}`, { path: "", problem: "", since: "" }]
])("review: start-refusal.json %s decodes as Go's", (text, want) => {
  expect(decodeStartRefusal(JSON.parse(text))).toEqual(want)
})

test("review: a null start-refusal.json is a refusal of nothing, as Go reads it", () => {
  const root = tempDir()
  fs.mkdirSync(join(root, "runtime"), { recursive: true, mode: 0o700 })
  fs.writeFileSync(join(root, "runtime", "start-refusal.json"), "null", { mode: 0o600 })
  expect(runOk(startRefusal(root))).toEqual({ path: "", problem: "", since: "" })
})
