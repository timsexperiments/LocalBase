// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Roots whose database a killed process left, and the files beside a database. */
import { Database } from "bun:sqlite"
import { describe, expect, setDefaultTimeout, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import * as backup from "../../src/backup/backup.ts"
import { Refused, stage, undo } from "../../src/backup/backup.ts"
import { NOT_INCLUDED_TOP } from "../../src/backup/layout.ts"
import { REPLACEABLE } from "../../src/backup/restoreTarget.ts"
import type { Root } from "../../src/root/root.ts"
import { inWAL, SIDECARS } from "../../src/store/store.ts"
import {
  backedUpRoot,
  cleanUpAfterAll,
  committing,
  countOn,
  crashWhileWriting,
  create,
  databaseIn,
  fail,
  goodBackup,
  inRollbackMode,
  isPutBack,
  keysNamed,
  newRoot,
  noWorkingFilesBeside,
  ok,
  onRootDB,
  plantRoot,
  REVOKE_ALL_KEYS,
  staged,
  stopAt,
  stoppedCleanly,
  takesAWrite,
  tempDir,
  text,
  tree,
  wholeDatabase,
  write
} from "./helpers.ts"
import { HEAVY_WORK_MS } from "../timeouts.ts"

setDefaultTimeout(HEAVY_WORK_MS)

cleanUpAfterAll()

const output = () => join(tempDir(), "x" + backup.EXTENSION)
const revoked = (db: string) => countOn(db, "SELECT COUNT(*) FROM api_keys WHERE revoked_at IS NOT NULL")
const unfinished = (db: string) => countOn(db, "SELECT COUNT(*) FROM sqlite_master WHERE name = 'crash_mid_write'")

/** The database is sound, and holds what was committed before the crash and nothing it left unfinished. */
const recovered = async (db: string, revocations: number) => {
  expect([await revoked(db), await unfinished(db)]).toEqual([revocations, 0])
  await wholeDatabase(db)
}

/**
 * Leaves a database as a version before write-ahead logging would, killed during a large write: pages changed
 * on disk, and a journal that undoes them. Both are taken from a copy with the write under way.
 */
const crashInRollbackMode = (dbPath: string) => {
  inRollbackMode(dbPath)
  const work = join(tempDir(), "copy.db")
  fs.copyFileSync(dbPath, work)
  const db = new Database(work)
  try {
    for (const s of ["PRAGMA cache_size=8", "PRAGMA cache_spill=1", "BEGIN", "CREATE TABLE crash_mid_write (x)"])
      db.run(s)
    for (let i = 0; i < 8; i++) db.run("INSERT INTO crash_mid_write VALUES (randomblob(65536))")
    for (const suffix of ["", "-journal"]) {
      const bytes = fs.readFileSync(work + suffix)
      if (bytes.length === 0) throw new Error(`${suffix} is empty, so this is not a crash`)
      write(dbPath + suffix, bytes)
    }
    db.run("ROLLBACK")
  } finally {
    db.close()
  }
}

describe("a crash in rollback mode", () => {
  const refuses = async (r: Root, attempt: () => Promise<unknown>) => {
    const before = tree(r.dir, "runtime")
    expect(text(await attempt())).toMatch(/never finished.* status/s)
    expect(tree(r.dir, "runtime")).toBe(before)
  }

  test("stops a backup and a restore, which say what to do, and nothing committed is lost", async () => {
    const { r, res } = await backedUpRoot()
    await onRootDB(r.db, REVOKE_ALL_KEYS)
    crashInRollbackMode(r.db)
    for (const dryRun of [true, false]) {
      await refuses(r, () => fail(backup.create({ root: r, output: output(), dryRun })))
    }
    await refuses(r, () => fail(stage(res.output, r.dir, true)))
    await recovered(r.db, 1)
    await create(r, false)
    const s = await ok(stage(res.output, r.dir, true))
    s.discard()
    expect(s.report.revocationsKept).toBe(1)
  })

  test("while a restore asked stops it", async () => {
    const { r, s } = await staged()
    crashInRollbackMode(r.db)
    await refuses(r, () => fail(s.commit()))
    await recovered(r.db, 0)
  })

  test("comes back with its journal from a restore that fails or crashes while moving them", async () => {
    const setUp = async () => {
      const set = await staged()
      set.s.live = undefined // as for a root the report couldn't read, so its journal is there to move
      crashInRollbackMode(set.r.db)
      return set
    }
    const steps: Array<string> = []
    await committing(await setUp(), { step: (at) => void steps.push(at) })
    const moves = steps.filter((step) => step.includes("local-base.db"))
    expect(moves).toContain("aside local-base.db-journal")
    for (const step of moves) {
      const failed = await committing(await setUp(), stopAt(step, "fail"))
      expect([step, text(failed.came)]).toEqual([step, expect.stringContaining("put back")])
      await recovered(failed.r.db, 0)
      const crashed = await committing(await setUp(), stopAt(step, "crash"))
      await ok(undo(crashed.r.dir))
      await recovered(crashed.r.db, 0)
    }
  }, 120_000)
})

describe("a crash in write-ahead logging", () => {
  test("is backed up as far as it had committed", async () => {
    const { r } = await newRoot()
    crashWhileWriting(r.db, true, REVOKE_ALL_KEYS)
    await recovered(await databaseIn((await create(r, false)).output), 1)
  })

  test("keeps its last writes through a restore: a revocation in the root, and all of it aside", async () => {
    const { r, res } = await backedUpRoot()
    crashWhileWriting(r.db, false, REVOKE_ALL_KEYS)
    const s = await ok(stage(res.output, r.dir, true))
    expect(s.report.revocationsKept).toBe(1)
    const { beforeDir } = await ok(s.commit())
    noWorkingFilesBeside(r.db)
    await recovered(r.db, 1)
    await recovered(join(beforeDir, "local-base.db"), 1)
  })

  test("while a restore asked stops it, and every row stays", async () => {
    const { r, s } = await staged()
    crashWhileWriting(r.db, true, REVOKE_ALL_KEYS)
    expect(text(await fail(s.commit()))).toContain("changed while this waited")
    await recovered(r.db, 1)
  })

  test("another database's -wal appearing while a restore asked is never opened", async () => {
    const { r: other } = await newRoot()
    crashWhileWriting(other.db, false, REVOKE_ALL_KEYS)
    const { r } = await newRoot()
    await stoppedCleanly(r.db)
    const s = await ok(stage(await goodBackup(), r.dir, true))
    write(r.db + "-wal", fs.readFileSync(other.db + "-wal"))
    const before = tree(r.dir, "runtime")
    const err = await fail(s.commit())
    expect(err).toBeInstanceOf(Refused)
    expect(text(err)).toContain("different copy of this database")
    expect(tree(r.dir, "runtime")).toBe(before)
  })

  // Were this read to fail, a revoked key would come back with only a caution to say so.
  test.each([
    ["nonsense", "not a shared memory file ".repeat(2000), 0o600],
    ["empty", "", 0o600],
    ["unreadable", "x", 0o000]
  ])("is still compared when its -shm is %s", async (_, body, mode) => {
    const { r, res } = await backedUpRoot()
    crashWhileWriting(r.db, false, REVOKE_ALL_KEYS)
    write(r.db + "-shm", body)
    fs.chmodSync(r.db + "-shm", mode)
    const s = await ok(stage(res.output, r.dir, true))
    s.discard()
    expect(s.report.revocationsKept).toBe(1)
    expect(s.report.cautions.join()).not.toContain("can't be read")
  })
})

describe("the files beside a database", () => {
  test("each has a reason to be left out of a backup, and is replaced in a restore, after the database", () => {
    for (const name of SIDECARS.map((suffix) => "local-base.db" + suffix)) {
      expect([name, NOT_INCLUDED_TOP[name] ?? "", REPLACEABLE.includes(name)]).toEqual([
        name,
        expect.stringMatching(/./),
        true
      ])
    }
    expect(REPLACEABLE[0]).toBe("local-base.db")
  })

  test.each([
    ["-wal-owner only, SQLite having dealt with its own, when it could be read", false],
    ["all of them, when it couldn't", true]
  ])("leave with the database they belong to: %s", async (_, unread) => {
    const { r, s } = await staged()
    if (unread) s.live = undefined
    const sqlites = ["-wal", "-shm", "-journal"]
    const bodies = SIDECARS.map((suffix) => [suffix, sqlites.includes(suffix) ? "" : "planted " + suffix] as const)
    for (const [suffix, body] of bodies) write(r.db + suffix, body)
    const { beforeDir } = await ok(s.commit())
    noWorkingFilesBeside(r.db)
    for (const [suffix, body] of bodies) {
      if (!unread && sqlites.includes(suffix)) continue
      expect([suffix, fs.readFileSync(join(beforeDir, "local-base.db" + suffix), "utf8")]).toEqual([suffix, body])
    }
    if (fs.existsSync(r.db + "-wal-owner")) expect(fs.readFileSync(r.db + "-wal-owner", "utf8")).not.toMatch(/^planted/)
  })

  test("come back with it when a restore is undone after its checks", async () => {
    const set = await staged()
    write(set.r.db + "-wal-owner", "planted owner")
    const failed = await committing(set, stopAt("finish", "fail"))
    expect(text(failed.came)).toContain("put back")
    isPutBack(failed.before, set.r.dir, "runtime")
  })

  test("the owner record beside a restored database is its own, or isn't there", async () => {
    const { r: from } = await plantRoot(tempDir())
    const { r } = await newRoot()
    await stoppedCleanly(r.db)
    const token = (path: string) =>
      fs
        .readFileSync(path + "-wal-owner", "utf8")
        .trim()
        .split(/\s+/)[0]
    const old = token(r.db)
    const { beforeDir } = await ok((await ok(stage((await create(from, false)).output, r.dir, true))).commit())
    expect(token(join(beforeDir, "local-base.db"))).toBe(old)
    if (fs.existsSync(r.db + "-wal-owner")) expect(token(r.db)).not.toBe(old)
    await takesAWrite(r.db)
  })

  test("a -shm left over, rubbish or another database's, does no harm to the next that opens it", async () => {
    const { r: other } = await newRoot()
    crashWhileWriting(other.db, false, `UPDATE api_keys SET name = 'in the other database'`)
    for (const shm of [Buffer.from("rubbish!".repeat(4096)), fs.readFileSync(other.db + "-shm")]) {
      const { r } = await newRoot()
      await stoppedCleanly(r.db)
      write(r.db + "-shm", shm)
      await onRootDB(r.db, `UPDATE api_keys SET name = 'written here'`)
      expect(await keysNamed(r.db, "written here")).toBe(1)
      await wholeDatabase(r.db)
    }
  })
})

test("a backup's database is in rollback mode, so it can't need a -wal", async () => {
  const { r, res } = await backedUpRoot()
  expect(inWAL(r.db)).toBe(true)
  expect([...fs.readFileSync(await databaseIn(res.output)).subarray(18, 20)]).toEqual([1, 1])
})

describe("a dry run changes nothing", () => {
  const dryRuns = async (r: Root) => {
    await ok(backup.create({ root: r, output: output(), dryRun: true }))
    const s = await ok(stage(await goodBackup(), r.dir, true))
    s.discard()
    return s.report
  }

  test("on a stopped root, or where a new one would go", async () => {
    const { r } = await newRoot()
    await stoppedCleanly(r.db)
    const before = tree(r.dir, "runtime", "logs")
    await dryRuns(r)
    expect(tree(r.dir, "runtime", "logs")).toBe(before)
    const parent = tempDir()
    ;(await ok(stage(await goodBackup(), join(parent, "target"), false))).discard()
    expect(fs.readdirSync(parent)).toEqual([])
  })

  test("on a root a process was killed on, and still sees its last write", async () => {
    const { r } = await newRoot()
    crashWhileWriting(r.db, false, REVOKE_ALL_KEYS)
    const files = () => [r.db, r.db + "-wal"].map((path) => fs.readFileSync(path).toString("base64"))
    const before = files()
    expect((await dryRuns(r)).revocationsKept).toBe(1)
    expect(files()).toEqual(before)
  })

  test("and needs no permission to write the root", async () => {
    const { r } = await newRoot()
    await stoppedCleanly(r.db)
    for (const path of [r.db, r.db + "-wal-owner"]) if (fs.existsSync(path)) fs.chmodSync(path, 0o400)
    fs.chmodSync(r.dir, 0o500)
    try {
      await dryRuns(r)
    } finally {
      fs.chmodSync(r.dir, 0o700)
    }
  })
})
