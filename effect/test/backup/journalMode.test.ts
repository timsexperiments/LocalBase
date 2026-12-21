// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A backup's database leaves its claimed journal mode behind (journal_mode_test.go). */
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import * as backup from "../../src/backup/backup.ts"
import { Refused, stage } from "../../src/backup/backup.ts"
import { modeAfterSettling, ModeStayedError, settleJournalMode } from "../../src/backup/restoreDatabase.ts"
import { makeClient } from "../../src/store/sqlite.ts"
import {
  cleanUpAfterAll,
  create,
  editDB,
  fail,
  leftovers,
  newRoot,
  ok,
  pack,
  read,
  tempDir,
  text,
  tree,
  withStore
} from "./helpers.ts"

cleanUpAfterAll()

const journalOf = (path: string): string => {
  const b = fs.readFileSync(path)
  if (b.length < 20) throw new Error(`${b.length} bytes isn't a database`)
  if (b[18] === 2 && b[19] === 2) return "wal"
  if (b[18] === 1 && b[19] === 1) return "rollback"
  return "unknown"
}

const beside = (path: string) => ["-wal", "-shm", "-journal"].filter((s) => fs.existsSync(path + s))

/** A backup whose database says it's in write-ahead mode. */
const claimingWAL = async (file: string) => {
  const e = await read(file)
  editDB(e, `PRAGMA journal_mode=WAL`)
  const db = e.find((x) => x.header.name === backup.FILES_PREFIX + "local-base.db")
  const claim = join(tempDir(), "claim.db")
  fs.writeFileSync(claim, db?.body ?? new Uint8Array(), { mode: 0o600 })
  expect(journalOf(claim)).toBe("wal")
  const out = join(tempDir(), "claiming" + backup.EXTENSION)
  pack(out, e)
  return out
}

const withKey = async () => {
  const { r, secret } = await newRoot(tempDir())
  return { r, secret, file: (await create(r, false)).output }
}

describe("journal mode", () => {
  // Another connection in the middle of a read keeps the database in write-ahead logging, and that's said.
  test("a mode that won't change is said", async () => {
    const path = join(tempDir(), "held.db")
    const db = new Database(path)
    const other = new Database(path)
    try {
      db.run("PRAGMA busy_timeout = 50")
      for (const s of ["PRAGMA journal_mode=WAL", "CREATE TABLE t (v TEXT)", "INSERT INTO t VALUES ('x')"]) db.run(s)
      other.run("PRAGMA busy_timeout = 50")
      other.run("BEGIN")
      expect(other.query("SELECT v FROM t").values()).toEqual([["x"]])
      await fail(Effect.flatMap(makeClient(db, false), (sql) => settleJournalMode(sql)))
    } finally {
      other.run("ROLLBACK")
      other.close()
      db.close()
    }
  })

  // How a database is journaled is the store's to decide, so a file's claim doesn't carry over.
  for (const [name, target] of [
    ["on a new root", async () => [join(tempDir(), "target"), false] as const],
    ["replacing a root", async (dir: string) => [dir, true] as const]
  ] as const) {
    test(`a file's claimed journal mode does not carry over: ${name}`, async () => {
      const restored = async (file: string, where: string, replace: boolean) => {
        await ok((await ok(stage(file, where, replace))).commit())
        const db = join(where, "local-base.db")
        return { mode: journalOf(db), extra: beside(db) }
      }
      const honest = await withKey()
      const [whereHonest, replaceHonest] = await target(honest.r.dir)
      const want = await restored(honest.file, whereHonest, replaceHonest)
      const k = await withKey()
      const bad = await claimingWAL(k.file)
      const [where, replace] = await target(k.r.dir)
      expect(await restored(bad, where, replace)).toEqual(want)
      const works = await withStore(join(where, "local-base.db"), (st) => st.resolveAPIKey(k.secret))
      expect(works).toBeDefined()
    })
  }

  // SQLite can answer with the mode it stayed in, without an error. That's a refusal too, in SQLite's word.
  test("a mode that stays is an error", async () => {
    const db = new Database(":memory:")
    try {
      const err = await fail(Effect.flatMap(makeClient(db, false), (sql) => settleJournalMode(sql)))
      expect(err).toBeInstanceOf(ModeStayedError)
      if (err instanceof ModeStayedError) expect(err.mode).toBe("memory")
    } finally {
      db.close()
    }
  })

  // Only SQLite's own words for a mode are ever shown.
  test("only SQLite's own words are shown", () => {
    for (const [answer, want] of Object.entries({
      delete: "",
      DELETE: "",
      wal: "its journal mode stayed wal",
      WAL: "its journal mode stayed wal",
      truncate: "its journal mode stayed truncate",
      "x\x1b[2Jy": "its journal mode didn't change",
      "": "its journal mode didn't change"
    })) {
      expect([answer, modeAfterSettling(answer)?.message ?? ""]).toEqual([answer, want])
    }
  })

  // When it can't be done, the restore stops there and says why, and nothing is left behind.
  for (const [name, err, says] of [
    [
      "the mode stayed",
      new ModeStayedError("wal"),
      "This backup's database can't be used: its journal mode stayed wal, so nothing was changed."
    ],
    ["the change failed", new Error("disk I/O error"), "The database can't be used: disk I/O error"]
  ] as const) {
    test(`a restore that can't settle the mode refuses: ${name}`, async () => {
      const k = await withKey()
      const parent = tempDir()
      const before = tree(k.r.dir)
      for (const [dir, replace] of [
        [join(parent, "target"), false],
        [k.r.dir, true]
      ] as const) {
        const got = await fail(stage(k.file, dir, replace, [], { settle: () => Effect.fail(err) }))
        expect(got).toBeInstanceOf(Refused)
        expect(text(got)).toBe(says)
      }
      expect(leftovers(parent)).toEqual([])
      expect(leftovers(dirname(k.r.dir))).toEqual([])
      expect(tree(k.r.dir)).toBe(before)
    })
  }

  // A connection that's closed is an error too, not a mode.
  test("a failed change of mode is an error", async () => {
    const db = new Database(join(tempDir(), "closed.db"))
    db.close()
    await fail(Effect.flatMap(makeClient(db, false), (sql) => settleJournalMode(sql)))
  })
})
