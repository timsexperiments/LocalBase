// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/obs: logs_char_test.go (the sink), jsonl_failure_test.go, rootfiles_test.go (the sink's links)
import { afterAll, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { ARCHIVES, describeOutage, goRename, reason, ROTATE_BYTES, Sink } from "../../src/obs/sink.ts"
import {
  Captured,
  cleanup,
  count,
  failingSink,
  isRoot,
  nearFull,
  perm,
  read,
  size,
  stopRotation,
  tempDir,
  victim,
  victimUntouched,
  wantUnsafe
} from "./helpers.ts"

afterAll(cleanup)

// ---- logs_char_test.go

test("TestSinkRotation", () => {
  const dir = join(tempDir(), "logs")
  const s = Sink.openSync(dir)
  try {
    expect(perm(dir)).toBe(0o700)
    expect(perm(s.path())).toBe(0o600)
    // A line that exactly fills the file stays; the next one rotates.
    nearFull(s, 6)
    s.writeLine("fits\n")
    expect(fs.existsSync(join(dir, "events.1.jsonl"))).toBe(false)
    s.size = ROTATE_BYTES - 1
    s.writeLine("second\n")
    const archive = join(dir, "events.1.jsonl")
    expect(perm(archive)).toBe(0o600)
    expect(read(s.path())).toBe("second\n")
    expect(read(archive).endsWith("fits\n")).toBe(true)
  } finally {
    s.close()
  }
})

test("TestSinkKeepsFiveArchives", () => {
  const dir = tempDir()
  const s = Sink.openSync(dir)
  try {
    const kept = 5 // written out: a change to the constant must fail here
    for (let i = 1; i <= kept + 3; i++) {
      s.writeLine(`generation ${i}\n`)
      s.size = ROTATE_BYTES // the next write rotates
    }
    s.writeLine("newest\n")
    expect(read(s.path())).toBe("newest\n")
    for (let i = 1; i <= kept; i++) {
      expect(read(join(dir, `events.${i}.jsonl`))).toBe(`generation ${kept + 3 - i + 1}\n`)
    }
    expect(fs.existsSync(join(dir, `events.${kept + 1}.jsonl`))).toBe(false)
    expect(fs.readdirSync(dir).length).toBe(kept + 1)
  } finally {
    s.close()
  }
})

test("TestSinkReopenCountsExistingSize", () => {
  const dir = tempDir()
  let s = Sink.openSync(dir)
  s.writeLine("before\n")
  s.close()
  s = Sink.openSync(dir)
  expect(s.size).toBe(7)
  s.writeLine("after\n")
  expect(read(s.path())).toBe("before\nafter\n")
  nearFull(s, 1)
  s.close()
  s = Sink.openSync(dir)
  s.writeLine("next\n")
  expect(fs.existsSync(join(dir, "events.1.jsonl"))).toBe(true)
  s.close()
})

test("TestSinkOversizedLine", () => {
  const s = Sink.openSync(tempDir())
  const big = new Uint8Array(ROTATE_BYTES + 10).fill(0x78)
  s.writeLine(big)
  expect(size(s.path())).toBe(big.length)
  s.close()
})

// Go's test has eight goroutines writing at once. Here writes are synchronous, so lines from
// interleaved async writers can't tear either; this checks none is lost or doubled across a rotation.
test("TestSinkConcurrentWrites", async () => {
  const dir = tempDir()
  const s = Sink.openSync(dir)
  nearFull(s, 200)
  const writers = 8
  const each = 50
  await Promise.all(
    Array.from({ length: writers }, async (_, w) => {
      for (let i = 0; i < each; i++) {
        s.writeLine(`w${w}-${i}\n`)
        await Promise.resolve()
      }
    })
  )
  const seen = new Map<string, number>()
  for (const name of ["events.jsonl", "events.1.jsonl"]) {
    for (const line of read(join(dir, name)).replaceAll("\x00", "").split("\n")) {
      if (line !== "") seen.set(line, (seen.get(line) ?? 0) + 1)
    }
  }
  expect(fs.existsSync(join(dir, "events.1.jsonl"))).toBe(true)
  for (let w = 0; w < writers; w++) for (let i = 0; i < each; i++) expect(seen.get(`w${w}-${i}`)).toBe(1)
  s.close()
})

test("TestSinkMirror", () => {
  const s = Sink.openSync(tempDir())
  const mirror = new Captured()
  s.mirror = mirror
  s.writeLine("seen\n")
  expect(mirror.toString()).toBe("seen\n")
  s.close()
})

// ---- rootfiles_test.go: the sink's links

test("TestSinkRefusesAPlantedLink", () => {
  const dir = tempDir()
  const v = victim()
  fs.symlinkSync(v.path, join(dir, "events.jsonl"))
  let err: unknown
  try {
    Sink.openSync(dir)
  } catch (e) {
    err = e
  }
  wantUnsafe(err, "symbolic link")
  victimUntouched(v)
})

test("TestRotatedFilesStayPrivate", () => {
  const dir = tempDir()
  const s = Sink.openSync(dir)
  s.complaints = new Captured()
  s.writeLine("first\n")
  s.size = ROTATE_BYTES
  s.writeLine("second\n")
  for (const name of ["events.jsonl", "events.1.jsonl"]) expect(perm(join(dir, name))).toBe(0o600)
  const v = victim()
  s.size = ROTATE_BYTES
  // Rotating renames the active path and opens it again; a link at that next open must be refused.
  // Plant one in the archive's place too: it is renamed, not followed.
  fs.symlinkSync(v.path, join(dir, "events.5.jsonl"))
  s.writeLine("third\n")
  s.size = ROTATE_BYTES
  fs.renameSync(s.path(), s.path() + ".moved")
  fs.symlinkSync(v.path, s.path())
  s.writeLine("fourth\n")
  victimUntouched(v)
  s.close()
})

// ---- jsonl_failure_test.go

// The finding: when rotating failed the line was written anyway, so a log that could not rotate
// grew without limit, and nobody was told.
test.skipIf(isRoot)("TestALogThatCannotRotateStaysBoundedAndSaysSo", () => {
  const { s, complaints } = failingSink()
  nearFull(s, 6)
  const before = size(s.path())
  stopRotation(s)
  const mirrored = new Captured()
  s.mirror = mirrored
  for (let i = 0; i < 3; i++) s.writeLine("over the limit\n")
  expect(size(s.path())).toBe(before)
  expect(count(complaints.toString(), "dropping")).toBe(1)
  expect(count(mirrored.toString(), "over the limit")).toBe(3)

  // And it recovers by itself, saying how many were lost.
  fs.chmodSync(s.dir, 0o700)
  s.writeLine("back, and over the limit\n")
  expect(read(s.path())).toBe("back, and over the limit\n")
  expect(complaints.toString()).toContain("3 events")
})

// Retrying the rotation must not eat the archives.
test("TestFailedRotationsLeaveTheArchivesAlone", () => {
  const { s } = failingSink()
  for (let i = 1; i <= ARCHIVES; i++) fs.writeFileSync(join(s.dir, `events.${i}.jsonl`), String(i), { mode: 0o600 })
  nearFull(s, 6)
  // Only the active file is stuck: the name it would move through is a directory with something in it.
  fs.mkdirSync(join(s.rotatingPath(), "x"), { recursive: true, mode: 0o700 })
  for (let i = 0; i < ARCHIVES + 2; i++) s.writeLine("over the limit\n")
  for (let i = 1; i <= ARCHIVES; i++) expect(read(join(s.dir, `events.${i}.jsonl`))).toBe(String(i))
})

// A file that cannot be opened again must not move the archives either, and comes back when it can.
test.skipIf(isRoot)("TestALogThatCannotReopenDoesNotLoseArchives", () => {
  const { s, complaints } = failingSink()
  nearFull(s, 6)
  // Force the state a failed open leaves.
  s.f?.close()
  s.f = undefined
  fs.writeFileSync(join(s.dir, "events.1.jsonl"), "old", { mode: 0o600 })
  stopRotation(s)
  fs.chmodSync(s.path(), 0o000)
  s.writeLine("lost\n")
  s.writeLine("lost too\n")
  expect(read(join(s.dir, "events.1.jsonl"))).toBe("old")
  expect(count(complaints.toString(), "dropping")).toBe(1)
  fs.chmodSync(s.dir, 0o700)
  fs.chmodSync(s.path(), 0o600)
  s.writeLine("back\n")
  expect(read(s.path()).endsWith("back\n")).toBe(true)
})

// A short write (a full disk) is reported and the size stays true. What it left is a torn line, so
// the next line starts on its own: one torn line costs one event, not two.
test("TestAShortWriteIsReportedAndDoesNotTearTheNextLine", () => {
  const { s, complaints } = failingSink()
  const real = s.write
  s.write = (p) => ({ n: real(p.subarray(0, Math.floor(p.length / 2))).n, err: new Error("no space left on device") })
  s.writeLine(`{"first":1}` + "\n")
  expect(complaints.toString()).toContain("no space left")
  expect(size(s.path())).toBe(s.size)
  s.write = real
  s.writeLine(`{"second":2}` + "\n")
  const got = read(s.path()).split("\n")
  expect(got.length).toBe(3)
  expect(got[1]).toBe(`{"second":2}`)
})

// Archives that can't move cost the old logs, not the new line, and it is reported.
test("TestArchivesThatCannotMoveAreReportedAndTheLineIsKept", () => {
  const { s, complaints } = failingSink()
  for (let i = 1; i <= ARCHIVES; i++) {
    fs.mkdirSync(join(s.dir, `events.${i}.jsonl`, "x"), { recursive: true, mode: 0o700 })
  }
  nearFull(s, 6)
  s.writeLine("over the limit\n")
  expect(read(s.path())).toBe("over the limit\n")
  expect(complaints.toString()).toContain("could not keep the last events log")
  expect(complaints.toString()).not.toContain(s.dir)
  expect(complaints.toString()).not.toContain("dropping")
})

/** A sink with its audit log started, its limit nearly reached and rotation impossible. */
const stuckAudit = () => {
  const { s, complaints } = failingSink()
  s.writeAudit("first\n")
  const a = s.audit
  if (a === undefined) throw new Error("no audit log")
  fs.truncateSync(a.path(), ROTATE_BYTES - 6)
  a.size = ROTATE_BYTES - 6
  stopRotation(s)
  return { s, a, complaints }
}

// The main log drops lines in an outage. An audit log keeps them, in a small overrun.
test.skipIf(isRoot)("TestAnAuditLogThatCannotRotateKeepsItsEvents", () => {
  const { s, a, complaints } = stuckAudit()
  for (let i = 0; i < 3; i++) s.writeAudit("what someone did\n")
  expect(count(read(a.path()), "what someone did")).toBe(3)
  expect(count(complaints.toString(), "past its limit")).toBe(1)
  const out = s.outages()
  expect(out.length).toBe(1)
  const o = out[0]
  expect(o?.log).toBe("audit")
  expect(o?.path).toBe(a.path())
  expect(o?.dropped).toBe(0)
  expect(o?.sizeBytes).toBe(a.size)
  expect(o?.reason).toContain("permission denied")
  expect(o?.since).not.toBe("")
  expect(o?.reason).not.toContain(s.dir)

  // And it catches up by itself.
  fs.chmodSync(s.dir, 0o700)
  s.writeAudit("back\n")
  expect(s.outages()).toEqual([])
  expect(read(a.path())).toBe("back\n")
})

// The overrun is small and it ends: past it the file stops growing and events go to stderr, whole,
// and past that they are lost, and it says so once.
test.skipIf(isRoot)("TestAnAuditLogPastItsOverrunGoesToStderrThenSaysItIsLosing", () => {
  const { s, a, complaints } = stuckAudit()
  fs.truncateSync(a.path(), ROTATE_BYTES + a.overrun)
  a.size = ROTATE_BYTES + a.overrun
  const before = a.size
  s.writeAudit("keep this\n")
  s.writeAudit("and this\n")
  expect(size(a.path())).toBe(before)
  expect(complaints.toString()).toContain("keep this\n")
  expect(complaints.toString()).toContain("and this\n")
  expect(count(complaints.toString(), "its events follow")).toBe(1)
  let out = s.outages()
  expect(out.length).toBe(1)
  expect(out[0]?.onStderr).toBe(2)
  expect(out[0]?.dropped).toBe(0)

  a.spilled = a.overrun - 4
  const written = complaints.length
  s.writeAudit("over\n")
  s.writeAudit("over\n")
  expect(complaints.toString().slice(written)).not.toContain("over\n")
  expect(count(complaints.toString(), "LOST")).toBe(1)
  out = s.outages()
  expect(out.length).toBe(1)
  expect(out[0]?.dropped).toBe(2)
})

// A file that can't even be opened used to lose the audit line in silence.
test("TestAnAuditLogThatCannotOpenDoesNotLoseTheLineSilently", () => {
  const { s, complaints } = failingSink()
  fs.mkdirSync(join(s.dir, "audit.jsonl"), { mode: 0o700 })
  s.writeAudit("what someone did\n")
  expect(complaints.toString()).toContain("what someone did\n")
  const out = s.outages()
  expect(out.length).toBe(1)
  expect(out[0]?.log).toBe("audit")
  expect(out[0]?.onStderr).toBe(1)
})

// The main log's outage is reported too, with what it lost, and ends when the log recovers.
test.skipIf(isRoot)("TestOutagesReportTheMainLog", () => {
  const { s } = failingSink()
  expect(s.outages()).toEqual([])
  nearFull(s, 6)
  stopRotation(s)
  s.writeLine("over the limit\n")
  s.writeLine("over the limit\n")
  const out = s.outages()
  expect(out.length).toBe(1)
  const o = out[0]
  if (o === undefined) throw new Error("no outage")
  expect(o.log).toBe("events")
  expect(o.dropped).toBe(2)
  expect(o.path).toBe(s.path())
  expect(o.sizeBytes).toBe(s.size)
  const since = Date.parse(o.since)
  expect(Number.isNaN(since)).toBe(false)
  const line = describeOutage(o, new Date(since + 90_000))
  for (const want of ["events log", s.path(), "permission denied", "1m30s ago", "2 events lost"]) {
    expect(line).toContain(want)
  }
  fs.chmodSync(s.dir, 0o700)
  s.writeLine("over the limit\n")
  expect(s.outages()).toEqual([])
})

// The command line writes its audit events to the same file as a running gateway, so what the
// gateway counted is not the whole file.
test.skipIf(isRoot)("TestAnotherProcessAppendingCountsTowardsTheLimit", () => {
  const { s } = failingSink()
  const other = Sink.openSync(s.dir)
  try {
    nearFull(s, 100)
    other.size = s.size
    other.writeLine("x".repeat(90) + "\n")
    stopRotation(s)
    s.writeLine("y".repeat(50) + "\n") // fits by what s counted alone
    expect(size(s.path())).toBeLessThanOrEqual(ROTATE_BYTES)
  } finally {
    other.close()
  }
})

// And it can rotate the file: the gateway then follows, or it would write to an archive.
test("TestAFileRotatedByAnotherProcessIsFollowed", () => {
  const { s } = failingSink()
  const other = Sink.openSync(s.dir)
  try {
    nearFull(s, 6)
    other.size = s.size
    other.writeLine("rotated by the other one\n")
    s.writeLine("mine, too long for what was left\n")
    expect(read(s.path())).toBe("rotated by the other one\nmine, too long for what was left\n")
    expect(fs.existsSync(join(s.dir, "events.2.jsonl"))).toBe(false)
    expect(size(join(s.dir, "events.1.jsonl"))).toBe(ROTATE_BYTES - 6)
  } finally {
    other.close()
  }
})

// A crash between the two renames leaves the rotating file. It is the newest archive.
test("TestAFileLeftMidRotationBecomesAnArchive", () => {
  const { s } = failingSink()
  fs.writeFileSync(s.rotatingPath(), "left by a crash\n", { mode: 0o600 })
  fs.writeFileSync(s.archive(1), "older\n", { mode: 0o600 })
  nearFull(s, 6)
  s.writeLine("over the limit\n")
  expect(read(s.archive(2))).toBe("left by a crash\n")
  expect(read(s.archive(3))).toBe("older\n")
  expect(size(s.archive(1))).toBe(ROTATE_BYTES - 6)
  expect(fs.existsSync(s.rotatingPath())).toBe(false)
})

// A planted link is the case most likely to name a path: it stays out of the complaint and the reason.
test("TestAPlantedLinkDoesNotPutThePathInAComplaint", () => {
  const { s, complaints } = failingSink()
  const target = join(tempDir(), "elsewhere")
  fs.writeFileSync(target, "", { mode: 0o600 })
  fs.symlinkSync(target, join(s.dir, "audit.jsonl"))
  s.writeAudit("what someone did\n")
  expect(complaints.toString()).not.toContain(s.dir)
  const out = s.outages()
  expect(out.length).toBe(1)
  expect(out[0]?.reason).not.toContain(s.dir)
  expect(out[0]?.reason).not.toBe("")
  expect(complaints.toString()).toContain("what someone did")
})

// doctor is where someone decides whether to act, so a copy on stderr doesn't read as safe.
test("TestDescribeSaysHowLongTheStderrCopyLasts", () => {
  const line = describeOutage(
    { log: "audit", path: "", sizeBytes: 0, reason: "", since: "", dropped: 0, onStderr: 2 },
    new Date()
  )
  expect(line).toContain("2 kept only in the service's stderr")
  expect(line.includes("newest 1 MiB survives the next start")).toBe(process.platform === "darwin")
})

// Writing after Close is the end of shutdown, not a failing log.
test("TestWritingAfterCloseIsQuiet", () => {
  const { s, complaints } = failingSink()
  expect(s.close()).toBeUndefined()
  const mirrored = new Captured()
  s.mirror = mirrored
  s.writeLine("late\n")
  expect(complaints.length).toBe(0)
  expect(mirrored.toString()).toBe("late\n")
})

// The reason is Go's text for the failure, not libuv's: os.Rename onto a directory is EEXIST.
test("review: reasons read as Go's errors do", () => {
  const { s, complaints } = failingSink()
  for (let i = 1; i <= ARCHIVES; i++) {
    fs.mkdirSync(join(s.dir, `events.${i}.jsonl`, "x"), { recursive: true, mode: 0o700 })
  }
  nearFull(s, 6)
  s.writeLine("over the limit\n")
  expect(complaints.toString()).toContain("could not keep an old events log: file exists\n")
  expect(complaints.toString()).toContain("may replace it: file exists\n")
  const dir = tempDir()
  const err = (f: () => void): unknown => {
    try {
      f()
    } catch (e) {
      return e
    }
    throw new Error("no error")
  }
  fs.writeFileSync(join(dir, "f"), "")
  fs.mkdirSync(join(dir, "d"))
  expect(reason(err(() => goRename(join(dir, "f"), join(dir, "d"))))).toBe("file exists")
  expect(reason(err(() => goRename(join(dir, "missing"), join(dir, "d"))))).toBe("no such file or directory")
  expect(reason(err(() => fs.openSync(join(dir, "d"), "w")))).toBe("is a directory")
  fs.symlinkSync("loop", join(dir, "loop"))
  expect(reason(err(() => fs.openSync(join(dir, "loop", "x"), "r")))).toBe("too many levels of symbolic links")
})
