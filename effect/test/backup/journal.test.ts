// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A root whose database a process left mid-write, in rollback-journal mode (journal_test.go). */
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import * as backup from "../../src/backup/backup.ts"
import { Refused, stage, undo } from "../../src/backup/backup.ts"
import { isUnfinishedWrite } from "../../src/backup/db.ts"
import { readableDatabase } from "../../src/backup/secrets.ts"
import {
  cleanUpAfterAll,
  countOn,
  create,
  databaseIn,
  exitOf,
  inRollbackMode,
  keyCount,
  fail,
  newRoot,
  ok,
  onRootDB,
  result,
  tempDir,
  text,
  tree,
  withStore
} from "./helpers.ts"

cleanUpAfterAll()

/**
 * crashMidWrite leaves a database as a version before write-ahead logging would, killed during a large write:
 * pages changed on disk, and a journal that undoes them. It writes to a copy and takes that copy's files while
 * the transaction is open, because a test can't kill itself.
 */
const crashMidWrite = (dbPath: string) => {
  inRollbackMode(dbPath)
  const work = join(tempDir(), "copy.db")
  fs.copyFileSync(dbPath, work)
  const db = new Database(work)
  try {
    db.run("PRAGMA cache_size=8")
    db.run("PRAGMA cache_spill=1")
    db.run("BEGIN")
    db.run("CREATE TABLE crash_mid_write (x)")
    for (let i = 0; i < 64; i++) db.run("INSERT INTO crash_mid_write VALUES (randomblob(65536))")
    for (const [from, to] of [
      [work, dbPath],
      [work + "-journal", dbPath + "-journal"]
    ] as const) {
      const b = fs.readFileSync(from)
      if (b.length === 0) throw new Error(`${from} is empty, so this is not a crash`)
      fs.writeFileSync(to, b, { mode: 0o600 })
    }
    db.run("ROLLBACK")
  } finally {
    db.close()
  }
}

/** A database and its journal are still a working pair: an ordinary open undoes the unfinished write. */
const recovers = (dbPath: string, keys: number) =>
  withStore(dbPath, (st) =>
    Effect.gen(function* () {
      const one = (q: string) => Effect.map(st.sql.unsafe(q).values, (r) => r[0]?.[0])
      expect(yield* one("PRAGMA integrity_check")).toBe("ok")
      expect(Number(yield* one(`SELECT COUNT(*) FROM sqlite_master WHERE name = 'crash_mid_write'`))).toBe(0)
      expect(Number(yield* one("SELECT COUNT(*) FROM api_keys"))).toBe(keys)
    })
  )

describe("a database left mid-write", () => {
  // The helper has to make what it says it makes, or every test here proves nothing.
  test("the crash is a real crash", async () => {
    const { r } = await newRoot(tempDir())
    const keys = await keyCount(r.db)
    crashMidWrite(r.db)
    expect(fs.existsSync(r.db + "-journal")).toBe(true)
    const read = await result(readableDatabase(r.db, {}))
    expect(read._tag === "Failure" && isUnfinishedWrite(read.failure)).toBe(true)
    await recovers(r.db, keys)
    expect(fs.existsSync(r.db + "-journal")).toBe(false)
  })

  test("a backup of a crashed root says what to do", async () => {
    const { r } = await newRoot(tempDir())
    const keys = await keyCount(r.db)
    crashMidWrite(r.db)
    const before = tree(r.dir, "runtime")
    for (const dryRun of [true, false]) {
      const why = text(await fail(backup.create({ root: r, output: join(tempDir(), "x" + backup.EXTENSION), dryRun })))
      expect(why).toContain("never finished")
      expect(why).toContain(" status")
    }
    expect(tree(r.dir, "runtime")).toBe(before)
    await recovers(r.db, keys)
    await create(r, false)
  })

  test("a restore over a crashed root says what to do", async () => {
    const { r } = await newRoot(tempDir())
    const res = await create(r, false)
    await onRootDB(r.db, `UPDATE api_keys SET revoked_at = '2026-11-02T00:00:00.000Z' WHERE revoked_at IS NULL`)
    const keys = await keyCount(r.db)
    crashMidWrite(r.db)
    const before = tree(r.dir, "runtime")
    const err = await fail(stage(res.output, r.dir, true))
    expect(err).toBeInstanceOf(Refused)
    expect(text(err)).toContain("never finished")
    expect(text(err)).toContain(" status")
    expect(tree(r.dir, "runtime")).toBe(before)
    // Once it is recovered, the revocation it held is seen, and stays.
    await recovers(r.db, keys)
    const s = await ok(stage(res.output, r.dir, true))
    s.discard()
    expect(s.report.revocationsKept).toBeGreaterThan(0)
    expect(s.report.keysLeftOut).toEqual([])
  })

  // A crash can also come after the checks, while the person reads the report.
  test("a crash while a restore asked stops it", async () => {
    const { r } = await newRoot(tempDir())
    const res = await create(r, false)
    const keys = await keyCount(r.db)
    const s = await ok(stage(res.output, r.dir, true))
    crashMidWrite(r.db)
    const before = tree(r.dir, "runtime")
    const err = await fail(s.commit())
    expect(err).toBeInstanceOf(Refused)
    expect(text(err)).toContain("never finished")
    expect(tree(r.dir, "runtime")).toBe(before)
    await recovers(r.db, keys)
  })
})

describe("a database left mid-write, restored over", () => {
  // As for a root that couldn't be read for the report: its database and journal go aside as a pair.
  test("a restore keeps a journal with its database", async () => {
    const { r } = await newRoot(tempDir())
    const res = await create(r, false)
    const keys = await keyCount(r.db)
    const s = await ok(stage(res.output, r.dir, true))
    s.live = undefined
    crashMidWrite(r.db)
    const done = await ok(s.commit())
    expect(fs.existsSync(r.db + "-journal")).toBe(false)
    await recovers(r.db, keys)
    await recovers(join(done.beforeDir, "local-base.db"), keys)
  })

  test("a failure or a crash brings back the database and its journal", async () => {
    const setup = async () => {
      const { r } = await newRoot(tempDir())
      const res = await create(r, false)
      const keys = await keyCount(r.db)
      const s = await ok(stage(res.output, r.dir, true))
      s.live = undefined // as for a root that couldn't be read for the report, so the journal is still there to move
      crashMidWrite(r.db)
      return { r, s, keys }
    }
    const all: Array<string> = []
    {
      const { s } = await setup()
      s.opts = {
        step: (step) => {
          all.push(step)
          return undefined
        }
      }
      await ok(s.commit())
    }
    expect(all).toContain("aside local-base.db-journal")
    for (const name of all) {
      for (const crash of [false, true]) {
        const { r, s, keys } = await setup()
        s.opts = {
          step: (step) => {
            if (step !== name) return undefined
            if (crash) throw new Error("crash")
            return new Error(`injected at ${step}`)
          }
        }
        if (crash) {
          const exit = await exitOf(s.commit())
          expect([name, Exit.hasDies(exit)]).toEqual([name, true])
          await ok(undo(r.dir))
        } else {
          expect([name, text(await fail(s.commit()))]).toEqual([name, expect.stringContaining("put back")])
        }
        await recovers(r.db, keys)
      }
    }
  }, 120_000)

  // A root is often replaced because its database is broken, so this can't refuse. But "nothing is
  // revoked" and "this couldn't be read" must not look the same.
  test("a restore over an unreadable database says so", async () => {
    const { r } = await newRoot(tempDir())
    const res = await create(r, false)
    fs.writeFileSync(r.db, "not a database ".repeat(400), { mode: 0o600 })
    const s = await ok(stage(res.output, r.dir, true))
    s.discard()
    const said = s.report.cautions.join("\n")
    expect(said).toContain("can't be read")
    expect(said).toContain("revoked")
  })

  // A gateway mid-write is the ordinary case: a working file exists, and is not a crash. The backup must
  // succeed, name the file, and hold only what has been committed.
  for (const [name, rollback, working] of [
    ["write-ahead logging", false, "local-base.db-wal"],
    ["a rollback journal", true, "local-base.db-journal"]
  ] as const) {
    test(`a backup during a write holds only what is finished: ${name}`, async () => {
      const { r } = await newRoot(tempDir())
      if (rollback) inRollbackMode(r.db)
      const writer = new Database(r.db)
      try {
        writer.run("PRAGMA busy_timeout = 5000")
        writer.run("BEGIN")
        writer.run(`UPDATE api_keys SET name = 'not finished'`)
        expect(fs.existsSync(join(r.dir, working))).toBe(true)
        const res = await create(r, false)
        const listed = res.manifest.notIncluded.filter((n) => n.what === working)
        expect(listed.length).toBe(1)
        expect(listed[0]?.unknown).toBe(false)
        expect(listed[0]?.why).not.toBe("")
        const copied = await databaseIn(res.output)
        expect(await countOn(copied, `SELECT COUNT(*) FROM api_keys WHERE name = 'not finished'`)).toBe(0)
      } finally {
        writer.run("ROLLBACK")
        writer.close()
      }
    })
  }
})
