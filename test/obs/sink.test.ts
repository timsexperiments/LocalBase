// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The event log and the audit log on disk: rotation, links, outages, and a second process on the same files. */
import { afterAll, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { Handler, LevelInfo, LevelWarn } from "../../src/obs/handler.ts"
import { snapshot } from "../../src/obs/read.ts"
import { ARCHIVES, AUDIT_OVERRUN, describeOutage, ROTATE_BYTES, Sink } from "../../src/obs/sink.ts"
import {
  Captured,
  cleanup,
  count,
  info,
  isRoot,
  leaveRoom,
  openLog,
  outsider,
  perm,
  read,
  size,
  stick,
  tempDir
} from "./helpers.ts"

afterAll(cleanup)

const LONG = "over the limit\n"

describe("rotation", () => {
  test("happens when a line doesn't fit, and every file stays private", () => {
    const { s, dir } = openLog()
    expect(perm(dir)).toBe(0o700)
    leaveRoom(s, 5)
    s.writeLine("fits\n")
    expect(fs.existsSync(s.archive(1))).toBe(false)
    s.writeLine("second\n")
    expect(read(s.path())).toBe("second\n")
    expect(read(s.archive(1)).endsWith("fits\n")).toBe(true)
    expect([perm(s.path()), perm(s.archive(1))]).toEqual([0o600, 0o600])
  })

  test("keeps five archives, the newest first", () => {
    const { s, dir } = openLog()
    for (let i = 1; i <= 8; i++) {
      s.writeLine(`generation ${i}\n`)
      s.size = ROTATE_BYTES
    }
    s.writeLine("newest\n")
    expect(
      fs
        .readdirSync(dir)
        .sort()
        .map((name) => read(join(dir, name)))
    ).toEqual([...[8, 7, 6, 5, 4].map((i) => `generation ${i}\n`), "newest\n"])
  })

  test("counts what a log held when it was opened", () => {
    const { s, dir } = openLog()
    s.writeLine("before\n")
    s.close()
    const again = openLog(dir).s
    again.writeLine("after\n")
    expect(read(again.path())).toBe("before\nafter\n")
    leaveRoom(again, 1)
    again.close()
    openLog(dir).s.writeLine("next\n")
    expect(fs.existsSync(again.archive(1))).toBe(true)
  })

  test("still writes a line longer than a whole log", () => {
    const { s } = openLog()
    const line = new Uint8Array(ROTATE_BYTES + 10).fill(0x78)
    s.writeLine(line)
    expect(size(s.path())).toBe(line.length)
  })

  test("takes up a file a crash left between its two renames, as the newest archive", () => {
    const { s } = openLog()
    fs.writeFileSync(s.rotatingPath(), "left by a crash\n", { mode: 0o600 })
    fs.writeFileSync(s.archive(1), "older\n", { mode: 0o600 })
    leaveRoom(s, 6)
    s.writeLine(LONG)
    expect([read(s.archive(2)), read(s.archive(3))]).toEqual(["left by a crash\n", "older\n"])
    expect(size(s.archive(1))).toBe(ROTATE_BYTES - 6)
    expect(fs.existsSync(s.rotatingPath())).toBe(false)
  })
})

describe("a planted link", () => {
  test("in place of the log is refused", () => {
    const [dir, other] = [tempDir(), outsider()]
    fs.symlinkSync(other.path, join(dir, "events.jsonl"))
    expect(() => Sink.openSync(dir)).toThrow("symbolic link")
    other.expectUntouched()
  })

  test("is never written through by a rotation", () => {
    const [{ s }, other] = [openLog(), outsider()]
    fs.symlinkSync(other.path, s.archive(ARCHIVES))
    s.size = ROTATE_BYTES
    s.writeLine("moves the link along\n")
    fs.renameSync(s.path(), s.path() + ".moved")
    fs.symlinkSync(other.path, s.path())
    s.size = ROTATE_BYTES
    s.writeLine("meets the link\n")
    other.expectUntouched()
  })

  test("in place of the audit log sends its events to stderr, without naming a path", () => {
    const [{ s, dir, complaints }, other] = [openLog(), outsider()]
    fs.symlinkSync(other.path, join(dir, "audit.jsonl"))
    s.writeAudit("what someone did\n")
    other.expectUntouched()
    expect(complaints.text).toContain("what someone did")
    expect(s.outages()).toMatchObject([{ log: "audit", onStderr: 1, reason: expect.stringMatching(/./) }])
    expect(complaints.text + s.outages()[0]?.reason).not.toContain(dir)
  })
})

describe("the event log", () => {
  test.skipIf(isRoot)(
    "that can't rotate stays bounded, says so once, and recovers with a count of what it lost",
    () => {
      const { s, complaints } = openLog()
      const mirror = new Captured()
      s.mirror = mirror
      expect(s.outages()).toEqual([])
      leaveRoom(s, 6)
      const stuck = stick(s)
      for (let i = 0; i < 3; i++) s.writeLine(LONG)
      expect(size(s.path())).toBe(ROTATE_BYTES - 6)
      expect([count(complaints.text, "dropping"), count(mirror.text, LONG)]).toEqual([1, 3])
      const [outage] = s.outages()
      if (outage === undefined) throw new Error("no outage")
      expect(outage).toMatchObject({ log: "events", dropped: 3, path: s.path(), sizeBytes: s.size })
      const said = describeOutage(outage, new Date(Date.parse(outage.since) + 90_000))
      for (const want of ["events log", s.path(), "permission denied", "1m30s ago", "3 events lost"]) {
        expect(said).toContain(want)
      }
      stuck.free()
      s.writeLine("back, and over the limit\n")
      expect(read(s.path())).toBe("back, and over the limit\n")
      expect(complaints.text).toContain("3 events")
      expect(s.outages()).toEqual([])
    }
  )

  test("that can't rotate leaves its archives alone, however often it tries", () => {
    const { s } = openLog()
    const archives = Array.from({ length: ARCHIVES }, (_, i) => s.archive(i + 1))
    for (const path of archives) fs.writeFileSync(path, path, { mode: 0o600 })
    leaveRoom(s, 6)
    fs.mkdirSync(join(s.rotatingPath(), "in the way"), { recursive: true, mode: 0o700 })
    for (let i = 0; i < ARCHIVES + 2; i++) s.writeLine(LONG)
    expect(archives.map(read)).toEqual(archives)
  })

  test.skipIf(isRoot)("that can't be opened again keeps its archives, and comes back when it can", () => {
    const { s, complaints } = openLog()
    leaveRoom(s, 6)
    s.f?.close()
    s.f = undefined // as a failed open leaves it
    fs.writeFileSync(s.archive(1), "old", { mode: 0o600 })
    const stuck = stick(s)
    fs.chmodSync(s.path(), 0o000)
    s.writeLine("lost\n")
    s.writeLine("lost too\n")
    expect([read(s.archive(1)), count(complaints.text, "dropping")]).toEqual(["old", 1])
    stuck.free()
    fs.chmodSync(s.path(), 0o600)
    s.writeLine("back\n")
    expect(read(s.path()).endsWith("back\n")).toBe(true)
  })

  test("whose archives can't move keeps the new line, and says what it lost without a path", () => {
    const { s, dir, complaints } = openLog()
    for (let i = 1; i <= ARCHIVES; i++) {
      fs.mkdirSync(join(s.archive(i), "in the way"), { recursive: true, mode: 0o700 })
    }
    leaveRoom(s, 6)
    s.writeLine(LONG)
    expect(read(s.path())).toBe(LONG)
    expect(complaints.text).toContain("could not keep the last events log")
    expect(complaints.text).not.toContain(dir)
  })

  test("on a full disk loses the torn line and not the next", () => {
    const { s, complaints } = openLog()
    const write = s.write
    s.write = (p) => ({ n: write(p.subarray(0, p.length / 2)).n, err: new Error("no space left on device") })
    s.writeLine(`{"first":1}\n`)
    expect(complaints.text).toContain("no space left")
    expect(size(s.path())).toBe(s.size)
    s.write = write
    s.writeLine(`{"second":2}\n`)
    expect(read(s.path()).split("\n").slice(1)).toEqual([`{"second":2}`, ""])
  })

  test("written to after it closes is quiet", () => {
    const { s, complaints } = openLog()
    expect(s.close()).toBeUndefined()
    const mirror = new Captured()
    s.mirror = mirror
    s.writeLine("late\n")
    expect([complaints.text, mirror.text]).toEqual(["", "late\n"])
  })
})

describe("another process on the same log", () => {
  test.skipIf(isRoot)("counts towards its limit", () => {
    const { s, dir } = openLog()
    const other = openLog(dir).s
    leaveRoom(s, 100)
    other.size = s.size
    other.writeLine("x".repeat(90) + "\n")
    stick(s)
    s.writeLine("y".repeat(50) + "\n")
    expect(size(s.path())).toBeLessThanOrEqual(ROTATE_BYTES)
  })

  test("that rotates it is followed to the new file", () => {
    const { s, dir } = openLog()
    const other = openLog(dir).s
    leaveRoom(s, 6)
    other.size = s.size
    other.writeLine("rotated by the other one\n")
    s.writeLine("mine, too long for what was left\n")
    expect(read(s.path())).toBe("rotated by the other one\nmine, too long for what was left\n")
    expect([size(s.archive(1)), fs.existsSync(s.archive(2))]).toEqual([ROTATE_BYTES - 6, false])
  })
})

describe("the audit log", () => {
  const CHANGE = ["event", "audit.api-key-changed"] as const

  test("is a private file of its own, that events only named like one stay out of", () => {
    const { s, dir } = openLog()
    const log = new Handler(s, LevelInfo)
    log.log(LevelInfo, "A change.", CHANGE, ["action", "create"])
    log.log(LevelWarn, "A request.", ["event", "http.request"])
    log.log(LevelInfo, "Not quite.", ["event", "auditing.something"])
    s.close()
    const names = (file: string) => [...read(join(dir, file)).matchAll(/"eventName":"([^"]+)"/g)].map((m) => m[1])
    expect(names("audit.jsonl")).toEqual([CHANGE[1]])
    expect(names("events.jsonl")).toEqual([CHANGE[1], "http.request", "auditing.something"])
    expect(perm(join(dir, "audit.jsonl"))).toBe(0o600)
    expect(s.audit?.f?.closed).toBe(true)
  })

  test("outlasts a flood of other events, and only a reader that asks sees it", () => {
    const { s, dir } = openLog()
    info(s, "A change.", CHANGE, ["target_id", "the-one-that-matters"])
    for (let i = 0; i <= ARCHIVES + 1; i++) {
      s.size = ROTATE_BYTES
      s.writeLine("a request\n")
    }
    const found = (audit: boolean) => Effect.runSync(snapshot(join(dir, ".."), { audit }, 10)).map((e) => e.raw)
    expect(found(true)).toEqual([expect.stringContaining("the-one-that-matters")])
    expect(found(false)).toEqual([])
  })

  test("rotates by itself, and keeps as many archives", () => {
    const { s, dir } = openLog()
    for (let i = 0; i <= ARCHIVES + 2; i++) {
      s.writeAudit("a change\n")
      if (s.audit !== undefined) s.audit.size = ROTATE_BYTES
    }
    expect(fs.readdirSync(dir).filter((name) => name.startsWith("audit")).length).toBe(ARCHIVES + 1)
    expect(fs.existsSync(s.archive(1))).toBe(false)
  })

  test("answers for itself alone: whether its last write failed, whatever the event log did", () => {
    const { s, dir } = openLog()
    const write = () => info(s, "A change.", CHANGE)
    s.f?.close()
    write()
    expect(s.auditErr()).toBeUndefined()
    expect(read(join(dir, "audit.jsonl"))).not.toBe("")
    const { audit } = s
    if (audit === undefined) throw new Error("no audit log")
    const working = audit.write
    audit.write = () => ({ n: 0, err: Object.assign(new Error("permission denied"), { code: "EACCES" }) })
    write()
    expect(s.auditErr()).toBeDefined()
    audit.write = working
    write()
    expect(s.auditErr()).toBeUndefined()
  })

  const stuckAudit = () => {
    const { s, dir, complaints } = openLog()
    s.writeAudit("first\n")
    if (s.audit === undefined) throw new Error("no audit log")
    leaveRoom(s.audit, 6)
    return { s, dir, a: s.audit, complaints, free: stick(s).free }
  }

  test.skipIf(isRoot)("that can't rotate goes past its limit and keeps every event, until it can", () => {
    const { s, dir, a, complaints, free } = stuckAudit()
    for (let i = 0; i < 3; i++) s.writeAudit("what someone did\n")
    expect([count(read(a.path()), "what someone did"), count(complaints.text, "past its limit")]).toEqual([3, 1])
    const outage = { log: "audit", path: a.path(), dropped: 0, sizeBytes: a.size }
    expect(s.outages()).toMatchObject([{ ...outage, reason: expect.stringContaining("permission denied") }])
    expect(s.outages()[0]?.reason).not.toContain(dir)
    free()
    s.writeAudit("back\n")
    expect([s.outages(), read(a.path())]).toEqual([[], "back\n"])
  })

  test.skipIf(isRoot)("past its overrun goes to stderr, and past that says once that events are lost", () => {
    const { s, a, complaints } = stuckAudit()
    leaveRoom(a, -AUDIT_OVERRUN)
    s.writeAudit("keep this\n")
    s.writeAudit("and this\n")
    expect(size(a.path())).toBe(ROTATE_BYTES + AUDIT_OVERRUN)
    expect(complaints.text).toMatch(/its events follow[^]*keep this\n[^]*and this\n/)
    expect(count(complaints.text, "its events follow")).toBe(1)
    expect(s.outages()).toMatchObject([{ onStderr: 2, dropped: 0 }])
    a.spilled = AUDIT_OVERRUN - 4
    s.writeAudit("lost\n")
    s.writeAudit("lost\n")
    expect(complaints.text).not.toContain("lost\n")
    expect(count(complaints.text, "LOST")).toBe(1)
    expect(s.outages()).toMatchObject([{ dropped: 2 }])
  })

  test("that can't be opened sends its events to stderr", () => {
    const { s, dir, complaints } = openLog()
    fs.mkdirSync(join(dir, "audit.jsonl"), { mode: 0o700 })
    s.writeAudit("what someone did\n")
    expect(complaints.text).toContain("what someone did\n")
    expect(s.auditErr()).toBeDefined()
    const [outage] = s.outages()
    if (outage === undefined) throw new Error("no outage")
    expect(outage).toMatchObject({ log: "audit", onStderr: 1 })
    const said = describeOutage(outage, new Date())
    expect(said).toContain("1 kept only in the service's stderr")
    expect(said.includes("newest 1 MiB survives the next start")).toBe(process.platform === "darwin")
  })
})
