// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Reading a database through a private copy, and the copies a crash leaves. */
import { Database } from "bun:sqlite"
import { beforeEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { basename, dirname, join } from "node:path"
import * as lease from "../../src/lease/lease.ts"
import * as Root from "../../src/root/root.ts"
import * as Store from "../../src/store/store.ts"
import {
  removeStage,
  STAGE_LOCK_NAME,
  STAGE_MAX_AGE_MS,
  STAGE_PREFIX,
  stageParent,
  stageTag,
  sweepStages
} from "../../src/store/walFiles.ts"
import {
  cleanUpAfterAll,
  close,
  crashedDatabase,
  holdInAnotherProcess,
  known,
  open,
  openReadOnly,
  resetEnv,
  rootFiles,
  run,
  runFailure,
  stoppedDatabase,
  tempDir,
  testEnv
} from "./helpers.ts"

cleanUpAfterAll()
beforeEach(() => resetEnv())

const states: ReadonlyArray<readonly [string, () => Promise<string>, string]> = [
  ["stopped, with a rollback journal", () => stoppedDatabase("delete"), "stored"],
  ["stopped", () => stoppedDatabase(), "stored"],
  ["killed", () => crashedDatabase(true), "only in the wal"],
  ["killed, its -shm gone", () => crashedDatabase(), "only in the wal"]
]

test.each(states)("a read-only root still reads, and does not change: %s", async (_, make, want) => {
  const path = await make()
  const dir = dirname(path)
  for (const name of fs.readdirSync(dir)) fs.chmodSync(join(dir, name), 0o400)
  fs.chmodSync(dir, 0o500)
  try {
    const before = rootFiles(dir)
    for (const opener of [open, openReadOnly]) {
      expect(await known(path, opener)).toBe(want)
      expect(rootFiles(dir)).toBe(before)
    }
  } finally {
    fs.chmodSync(dir, 0o700)
  }
})

describe("a read-only open", () => {
  const untouched = states.filter(([name]) => name !== "killed")
  test.each(untouched)("leaves the root as it was, and takes its copy away: %s", async (_, make, want) => {
    const path = await make()
    const before = rootFiles(dirname(path))
    const said: Array<string> = []
    const st = await run(Store.openReadOnlyWith(path, (l) => said.push(l)))
    expect(await run(st.setting("known"))).toBe(want)
    expect(said.length).toBe(st.stage === "" ? 0 : 1)
    await close(st)
    expect(rootFiles(dirname(path))).toBe(before)
    if (st.stage !== "") expect(fs.existsSync(st.stage)).toBe(false)
  })

  test.each([
    ["in place", true],
    ["from a copy", false]
  ])("leaves nothing in this process attached to the file: %s", async (_, inPlace) => {
    const path = await stoppedDatabase()
    if (inPlace) fs.writeFileSync(path + "-shm", "", { mode: 0o600 })
    for (let i = 0; i < 3; i++) await close(await openReadOnly(path))
    const db = new Database(path)
    try {
      db.run("PRAGMA busy_timeout = 0")
      db.run("PRAGMA locking_mode=EXCLUSIVE")
      expect(() => db.run("BEGIN EXCLUSIVE")).not.toThrow()
    } finally {
      db.close()
    }
  })

  test("readablePath copies only what cannot be read in place, and done removes it", async () => {
    const path = await stoppedDatabase()
    const copy = await run(Store.readablePath(path))
    expect(fs.readFileSync(copy.read)).toEqual(fs.readFileSync(path))
    copy.done()
    expect(fs.existsSync(copy.read)).toBe(false)
    const rollback = await stoppedDatabase("delete")
    const inPlace = await run(Store.readablePath(rollback))
    expect(inPlace.read).toBe(rollback)
    inPlace.done()
    expect(fs.existsSync(rollback)).toBe(true)
  })
})

const makeRoot = async () => {
  const r = await run(Root.init(join(tempDir(), "root")))
  await close(await open(r.db))
  return r
}

describe("a root another process holds", () => {
  test.each(["gateway", "lease"])(
    "is not copied, as its files could be torn: %s",
    async (kind) => {
      const r = await makeRoot()
      const holder = await holdInAnotherProcess("hold-root", [r.dir], "HOLDING", { HOLD_KIND: kind })
      try {
        expect((await runFailure(Store.openReadOnly(r.db)))._tag).toBe("InUseError")
      } finally {
        await holder.stop()
      }
      await close(await openReadOnly(r.db))
    },
    30_000
  )

  test("this process's own lease does not count", async () => {
    const r = await makeRoot()
    const l = await run(lease.acquireOperation(r.dir, "backup"))
    try {
      await close(await openReadOnly(r.db))
    } finally {
      await run(l.release)
    }
  })
})

describe("copies left behind", () => {
  const GONE = 1 << 22
  const old = () => new Date(Date.now() - 2 * STAGE_MAX_AGE_MS)
  const leave = (parent: string, name: string, at = old(), lock = false) => {
    const path = join(parent, name)
    fs.mkdirSync(path, { mode: 0o700 })
    if (lock) fs.writeFileSync(join(path, STAGE_LOCK_NAME), "", { mode: 0o600 })
    fs.utimesSync(path, at, at)
    return path
  }

  test.each<[string, string, Date | undefined, boolean, boolean]>([
    ["an old one whose process has gone", `${STAGE_PREFIX}${GONE}-a`, undefined, false, true],
    ["a recent one", `${STAGE_PREFIX}${GONE}-a`, new Date(), false, false],
    ["one whose process is alive", `${STAGE_PREFIX}${process.ppid}-a`, undefined, false, false],
    ["one whose pid was reused: nobody holds its lock", `${STAGE_PREFIX}${process.ppid}-a`, undefined, true, true],
    ["this process's own", `${STAGE_PREFIX}${process.pid}-a`, undefined, true, false],
    ["another folder", "something-else", undefined, false, false]
  ])("%s", (_, name, at, lock, swept) => {
    const parent = tempDir()
    const path = leave(parent, name, at, lock)
    sweepStages(parent, Date.now())
    expect(fs.existsSync(path)).toBe(!swept)
  })

  test("one that cannot be removed is left quietly, and the rest still go", () => {
    const parent = tempDir()
    const stuck = leave(parent, `${STAGE_PREFIX}${GONE}-a`)
    fs.mkdirSync(join(stuck, "sub"))
    fs.writeFileSync(join(stuck, "sub", "f"), "x")
    fs.chmodSync(join(stuck, "sub"), 0o500)
    fs.utimesSync(stuck, old(), old())
    const gone = leave(parent, `${STAGE_PREFIX}${GONE}-b`)
    try {
      sweepStages(parent, Date.now())
      removeStage(stuck)
      expect([fs.existsSync(gone), fs.existsSync(join(stuck, "sub", "f"))]).toEqual([false, true])
    } finally {
      fs.chmodSync(join(stuck, "sub"), 0o700)
    }
  })

  test("a read sweeps the temporary folder too", async () => {
    const left = leave(testEnv["TMPDIR"]!, `${STAGE_PREFIX}${GONE}-x`)
    await close(await openReadOnly(await stoppedDatabase()))
    expect(fs.existsSync(left)).toBe(false)
  })

  test("a killed read's copy is listed under its own root, and removed only when asked", async () => {
    const [mine, other] = [await makeRoot(), await makeRoot()]
    const holder = await holdInAnotherProcess("read-copy", [mine.db], "HOLDING ")
    const otherHolder = await holdInAnotherProcess("read-copy", [other.db], "HOLDING ")
    const stageOf = (h: typeof holder) => h.line.slice("HOLDING ".length).trim()
    const paths = async () => {
      const found = await run(Store.readCopies(mine.dir))
      return { reading: found.reading.map((c) => c.path), left: found.left.map((c) => c.path) }
    }
    try {
      const stage = stageOf(holder)
      expect(await paths()).toEqual({ reading: [stage], left: [] })
      await runFailure(Store.removeReadCopy({ path: stage, bytes: 0 }))
      await holder.kill()
      expect(await paths()).toEqual({ reading: [], left: [stage] })
      expect((await run(Store.readCopies(mine.dir))).left[0]!.bytes).toBeGreaterThan(0)
      await run(Store.removeReadCopy({ path: stage, bytes: 0 }))
      expect([fs.existsSync(stage), fs.existsSync(stageOf(otherHolder))]).toEqual([false, true])
    } finally {
      await holder.kill()
      await otherHolder.kill()
    }
  }, 30_000)

  test("a symlink named like a copy is not followed", async () => {
    const root = join(tempDir(), "root")
    const precious = join(tempDir(), "keep")
    fs.writeFileSync(precious, "x")
    const parent = await run(stageParent)
    const link = join(parent, `${STAGE_PREFIX}${GONE}-${await run(stageTag(root))}-x`)
    fs.symlinkSync(dirname(precious), link)
    sweepStages(parent, Date.now() + 2 * STAGE_MAX_AGE_MS)
    expect(await run(Store.readCopies(root))).toEqual({ left: [], reading: [] })
    await runFailure(Store.removeReadCopy({ path: link, bytes: 0 }))
    expect([basename(precious), fs.existsSync(precious)]).toEqual(["keep", true])
  })
})
