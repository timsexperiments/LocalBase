// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The lock that the operating system holds for a process: one at a time, and never longer than that process lives. */
import { afterEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import {
  clearOlder,
  holds,
  isLocked,
  LockUnavailable,
  olderOwner,
  presence,
  tryLock,
  unlock
} from "../../src/lease/lock.ts"
import { cleanUpAfterAll, plant, tempDir } from "../root/helpers.ts"

cleanUpAfterAll()

const PROBE = join(import.meta.dir, "probe.ts")
const undo: Array<() => void> = []
afterEach(() => undo.splice(0).forEach((f) => f()))

const elsewhere = (path: string) => Bun.spawnSync(["bun", PROBE, "try", path]).stdout.toString().trim()

/** Another process that holds the lock, and has a child that goes on without it. */
const holder = async (path: string) => {
  const p = Bun.spawn(["bun", PROBE, "hold", path], { stdout: "pipe", stderr: "inherit" })
  const { value } = await p.stdout.getReader().read()
  const [said, child] = Buffer.from(value ?? [])
    .toString()
    .trim()
    .split(" ")
  undo.push(() => (p.kill("SIGKILL"), void process.kill(Number(child), "SIGKILL")))
  expect(said).toBe("held")
  return { p, child: Number(child) }
}

test("goes to one at a time, also within a process, and is private", () => {
  const path = join(tempDir(), "a b#?%.db")
  expect([isLocked(path), fs.existsSync(path)]).toEqual([false, false])
  expect([tryLock(path), tryLock(path), holds(path), isLocked(path), elsewhere(path)]).toEqual([
    ...[true, false, true, true],
    "taken"
  ])
  expect([fs.statSync(path).mode & 0o777, fs.statSync(path).size]).toEqual([0o600, 0])
  unlock(path)
  expect([holds(path), isLocked(path), elsewhere(path), tryLock(path)]).toEqual([false, false, "free", true])
  unlock(path)
  unlock(path)
})

test("is kept through a pause and clean-ups of memory, and ends with its process though a child goes on", async () => {
  const path = join(tempDir(), "lock.db")
  const { p, child } = await holder(path)
  expect([isLocked(path), holds(path), tryLock(path)]).toEqual([true, false, false])
  p.kill("SIGSTOP")
  await Bun.sleep(50)
  expect([isLocked(path), tryLock(path)]).toEqual([true, false])
  p.kill("SIGKILL")
  await p.exited
  expect([presence(child), isLocked(path), tryLock(path)]).toEqual([1, false, true])
  unlock(path)
})

test("that a disk can't give is an error, and counts as held", () => {
  const path = join(tempDir(), "lock.db")
  fs.mkdirSync(path)
  expect(() => tryLock(path)).toThrow(LockUnavailable)
  expect([holds(path), isLocked(path)]).toEqual([false, true])
})

describe("on a file that can't be written", () => {
  test.each([0o400, 0o444, 0o000])("mode %o is mended, and goes to one", async (mode) => {
    const path = join(tempDir(), "lock.db")
    fs.writeFileSync(path, "", { mode: 0o600 })
    fs.chmodSync(path, mode)
    await holder(path)
    // A holder keeps it, even if the file is protected later.
    fs.chmodSync(path, mode)
    expect([isLocked(path), tryLock(path)]).toEqual([true, false])
    expect(fs.statSync(path).mode & 0o777).toBe(0o600)
  })

  test.skipIf(process.platform !== "darwin")("and can't be mended, nobody gets it, and it counts as held", () => {
    const path = join(tempDir(), "lock.db")
    fs.writeFileSync(path, "", { mode: 0o600 })
    Bun.spawnSync(["chflags", "uchg", path])
    undo.push(() => void Bun.spawnSync(["chflags", "nouchg", path]))
    expect(() => tryLock(path)).toThrow("can't be written")
    expect([holds(path), isLocked(path)]).toEqual([false, true])
  })
})

test("needs no other file, and leaves none after a kill", async () => {
  const path = join(tempDir(), "lock.db")
  const { p } = await holder(path)
  expect(fs.readdirSync(join(path, ".."))).toEqual(["lock.db"])
  p.kill("SIGKILL")
  await p.exited
  expect([fs.readdirSync(join(path, "..")), fs.statSync(path).size]).toEqual([["lock.db"], 0])
})

test("of an older version is its owner's until that is certainly dead", () => {
  const dir = join(tempDir(), "older.lock")
  const owner = (body: string) => plant(join(dir, "owner.json"), 0o600, body)
  expect(olderOwner(dir)).toBeUndefined()
  fs.mkdirSync(dir)
  expect(olderOwner(dir)).toBe(0)
  owner("{ not json")
  expect(olderOwner(dir)).toBe(0)
  owner(JSON.stringify({ pid: process.pid }))
  expect([olderOwner(dir), olderOwner(dir, () => false)]).toEqual([process.pid, undefined])
  clearOlder(dir)
  expect(olderOwner(dir)).toBe(process.pid)
  owner(JSON.stringify({ pid: Bun.spawnSync(["true"]).pid }))
  expect(olderOwner(dir)).toBeUndefined()
  clearOlder(dir)
  expect(fs.readdirSync(join(dir, ".."))).toEqual([])
})

test("asks about a pid as the system would cut it", () => {
  expect([presence(2 ** 31), presence(2 ** 32 + process.pid)]).toEqual([0, 1])
})
