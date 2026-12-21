// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A root in write-ahead logging: crashes, the files beside a database, and dry runs (wal_test.go). */
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import * as backup from "../../src/backup/backup.ts"
import { Refused, stage } from "../../src/backup/backup.ts"
import { withReadOnly } from "../../src/backup/db.ts"
import { journalPath } from "../../src/backup/journal.ts"
import { NOT_INCLUDED_TOP } from "../../src/backup/layout.ts"
import { REPLACEABLE } from "../../src/backup/restoreTarget.ts"
import { readableDatabase } from "../../src/backup/secrets.ts"
import { TYPE_REG } from "../../src/backup/tar.ts"
import * as Store from "../../src/store/store.ts"
import {
  cleanUpAfterAll,
  crashWhileWriting,
  create,
  databaseIn,
  fail,
  isPutBack,
  keyCount,
  newRoot,
  noWorkingFilesBeside,
  ok,
  pack,
  read,
  reseal,
  REVOKE_ALL_KEYS,
  rootAsItIs,
  stoppedCleanly,
  takesAWrite,
  tempDir,
  text,
  tree,
  wholeDatabase,
  withStore
} from "./helpers.ts"

cleanUpAfterAll()

/** One value read from a database opened read-only, the way the unit reads one. */
const readOnly = (path: string, query: string) =>
  ok(withReadOnly(path, {}, ({ sql }) => Effect.map(sql.unsafe(query).values, (r) => r[0]?.[0])))

const REVOKED = "SELECT COUNT(*) FROM api_keys WHERE revoked_at IS NOT NULL"
const UNFINISHED = "SELECT COUNT(*) FROM sqlite_master WHERE name = 'crash_mid_write'"

/** What the store sees in a database: integrity, revoked keys, and the table a crash never finished. */
const opened = (path: string) =>
  withStore(path, (st) =>
    Effect.gen(function* () {
      const one = (q: string) => Effect.map(st.sql.unsafe(q).values, (r) => r[0]?.[0])
      return {
        integrity: yield* one("PRAGMA integrity_check"),
        revoked: Number(yield* one(REVOKED)),
        unfinished: Number(yield* one(UNFINISHED))
      }
    })
  )

describe("a crash in write-ahead logging", () => {
  // The helper has to make what it says it makes: a committed write that isn't in the main file, an
  // unfinished one that was spilled, and a read that isn't refused.
  test("leaves its write only in the -wal", async () => {
    const { r } = await newRoot(tempDir())
    crashWhileWriting(r.db, true, REVOKE_ALL_KEYS)
    const alone = join(tempDir(), "alone.db")
    fs.copyFileSync(r.db, alone)
    expect(Number(await readOnly(alone, REVOKED))).toBe(0)
    await ok(readableDatabase(r.db, {}))
    expect(Number(await readOnly(r.db, REVOKED))).toBeGreaterThan(0)
    expect(Number(await readOnly(r.db, UNFINISHED))).toBe(0)
    expect(await readOnly(r.db, "PRAGMA integrity_check")).toBe("ok")
  })

  // SQLite recovers a -wal by itself, and what's read is a consistent state, so this isn't refused as a
  // rollback journal is. The backup holds what was committed, and nothing that wasn't.
  test("a backup holds only what was committed", async () => {
    const { r } = await newRoot(tempDir())
    crashWhileWriting(r.db, true, REVOKE_ALL_KEYS)
    const copied = await databaseIn((await create(r, false)).output)
    expect(await readOnly(copied, "PRAGMA integrity_check")).toBe("ok")
    expect(Number(await readOnly(copied, REVOKED))).toBeGreaterThan(0)
    expect(Number(await readOnly(copied, UNFINISHED))).toBe(0)
  })

  // What the root had goes aside whole, and nothing of it stays beside the restored database. Reading a
  // revocation from the -wal also keeps it.
  test("a restore over it keeps its write", async () => {
    const { r } = await newRoot(tempDir())
    const older = await create(r, false)
    crashWhileWriting(r.db, false, REVOKE_ALL_KEYS)
    const s = await ok(stage(older.output, r.dir, true))
    expect(s.report.revocationsKept).toBeGreaterThan(0)
    const done = await ok(s.commit())
    noWorkingFilesBeside(r.db)
    const restored = await opened(r.db)
    expect(restored.integrity).toBe("ok")
    expect(restored.revoked).toBeGreaterThan(0)
    const aside = await opened(join(done.beforeDir, "local-base.db"))
    expect(aside.integrity).toBe("ok")
    expect(aside.revoked).toBeGreaterThan(0)
  })

  // A stop says nothing was changed, and on a root a crash left with a -wal that's true of its rows: what the
  // crash committed stays, and what it didn't finish doesn't appear.
  test("a stop on a crashed root keeps every row", async () => {
    const { r } = await newRoot(tempDir())
    const s = await ok(stage((await create(r, false)).output, r.dir, true))
    const keys = await keyCount(r.db)
    crashWhileWriting(r.db, true, REVOKE_ALL_KEYS)
    const err = await fail(s.commit())
    expect(err).toBeInstanceOf(Refused)
    expect(text(err)).toContain("changed while this waited")
    expect(fs.existsSync(journalPath(r.dir))).toBe(false)
    const now = await opened(r.db)
    expect(now).toEqual({ integrity: "ok", revoked: keys, unfinished: 0 })
  })

  // A -wal that isn't this database's, appearing while the person reads the report, stops the restore before
  // anything opens the database. Opening would replay it, and closing would write it in.
  test("a foreign -wal after the report stops a restore", async () => {
    const { r: other } = await newRoot(tempDir())
    crashWhileWriting(other.db, false, REVOKE_ALL_KEYS)
    const foreign = fs.readFileSync(other.db + "-wal")
    const { r } = await newRoot(tempDir())
    await stoppedCleanly(r.db)
    const s = await ok(stage((await create(r, false)).output, r.dir, true))
    fs.writeFileSync(r.db + "-wal", foreign, { mode: 0o600 })
    const before = tree(r.dir, "runtime")
    const err = await fail(s.commit())
    expect(err).toBeInstanceOf(Refused)
    expect(text(err)).toContain("different copy of this database")
    expect(tree(r.dir, "runtime")).toBe(before)
  })
})

describe("the files beside a database", () => {
  // Whatever belongs with a database goes where it goes. A root that was read for the report is held and
  // switched out of write-ahead logging first, and SQLite deals with its own files then. One that couldn't
  // be read is moved as it is, with all of them.
  for (const [name, couldntBe, ownFiles] of [
    ["a root that could be read", false, ["-wal", "-shm", "-journal"]],
    ["a root that couldn't", true, []]
  ] as const) {
    test(`every one leaves with its database: ${name}`, async () => {
      const { r } = await newRoot(tempDir())
      const s = await ok(stage((await create(r, false)).output, r.dir, true))
      if (couldntBe) s.live = undefined
      const planted: Record<string, string> = {}
      for (const suffix of Store.SIDECARS) {
        // An empty -wal and -journal, so that nothing replays them, and this checks only where they go.
        const body = suffix === "-wal" || suffix === "-journal" || suffix === "-shm" ? "" : "planted " + suffix
        planted[suffix] = body
        fs.writeFileSync(r.db + suffix, body, { mode: 0o600 })
      }
      const done = await ok(s.commit())
      noWorkingFilesBeside(r.db)
      for (const [suffix, body] of Object.entries(planted)) {
        if ((ownFiles as ReadonlyArray<string>).includes(suffix)) continue
        const moved = join(done.beforeDir, "local-base.db" + suffix)
        expect([suffix, fs.existsSync(moved) ? fs.readFileSync(moved, "utf8") : undefined]).toEqual([suffix, body])
      }
      const owner = r.db + "-wal-owner"
      if (fs.existsSync(owner)) expect(fs.readFileSync(owner, "utf8")).not.toStartWith("planted")
    })
  }

  // An undone restore puts each of them back as it was, byte for byte, and removes what the restored
  // database wrote.
  test("an undone restore puts every one back", async () => {
    const { r } = await newRoot(tempDir())
    const s = await ok(stage((await create(r, false)).output, r.dir, true))
    fs.writeFileSync(r.db + "-wal-owner", "planted owner", { mode: 0o600 })
    const before = rootAsItIs(r.dir, "runtime")
    // After the checks, which open the restored database and so write its owner file.
    s.opts = { step: (step) => (step === "finish" ? new Error("injected") : undefined) }
    expect(text(await fail(s.commit()))).toContain("put back")
    isPutBack(before, r.dir, "runtime")
  })

  // A file can't bring its own: a -wal in a backup would be replayed into the database it names.
  for (const suffix of Store.SIDECARS) {
    test(`a backup carrying one is refused: ${suffix}`, async () => {
      const { r } = await newRoot(tempDir())
      const e = await read((await create(r, false)).output)
      const body = new TextEncoder().encode("carried")
      e.push({
        header: {
          name: backup.FILES_PREFIX + "local-base.db" + suffix,
          typeflag: TYPE_REG,
          mode: 0o600,
          size: body.length,
          mtime: 0
        },
        body
      })
      reseal(e)
      const bad = join(tempDir(), "b" + backup.EXTENSION)
      pack(bad, e)
      const err = await fail(stage(bad, join(tempDir(), "target"), false))
      expect(text(err)).toContain("local-base.db" + suffix)
    })
  }

  // One list says what belongs with a database. A file added to it has to be handled here too.
  test("every one is handled", () => {
    for (const suffix of Store.SIDECARS) {
      const name = "local-base.db" + suffix
      expect([name, (NOT_INCLUDED_TOP[name] ?? "") !== ""]).toEqual([name, true])
      expect([name, REPLACEABLE.includes(name)]).toEqual([name, true])
    }
    // The database goes in last, and that depends on it being first here.
    expect(REPLACEABLE[0]).toBe("local-base.db")
  })

  // Closing the connection a restore holds deletes whatever journal is at its path in Go's SQLite, even with
  // its own database moved away. So it has to close while the restore's journal still keeps every command
  // out. The system SQLite Bun uses leaves that journal once the database has moved, so what shows the close
  // here is the lock: the database it held takes another connection's lock at once.
  for (const [name, fails] of [
    ["finishing", false],
    ["going back", true]
  ] as const) {
    test(`the held database closes while commands are still kept out: ${name}`, async () => {
      const { r } = await newRoot(tempDir())
      const s = await ok(stage((await create(r, false)).output, r.dir, true))
      const journal = r.db + "-journal"
      const original = fs.statSync(r.db).ino
      /** Where the database the restore held is now: aside, or back. */
      const held = () =>
        [r.db, ...fs.readdirSync(r.dir).map((n) => join(r.dir, n, "local-base.db"))].find(
          (p) => fs.existsSync(p) && fs.statSync(p).ino === original
        )
      const unlocked = (path: string | undefined) => {
        if (path === undefined) return false
        const db = new Database(path)
        try {
          db.run("PRAGMA busy_timeout = 0")
          db.run("BEGIN EXCLUSIVE")
          db.run("ROLLBACK")
          return true
        } catch {
          return false
        } finally {
          db.close()
        }
      }
      let lockedBefore = false
      let closed = false
      let keptOut = false
      s.opts = {
        step: (at) => {
          if (at === "finish") {
            lockedBefore = !unlocked(held())
            fs.writeFileSync(journal, "a command's", { mode: 0o600 })
            if (fails) return new Error("injected")
          }
          if (at === "released" || at === "undo released") {
            closed = unlocked(held())
            keptOut = fs.existsSync(journalPath(r.dir))
          }
          return undefined
        }
      }
      const r2 = await Effect.runPromise(Effect.result(s.commit()))
      expect(r2._tag === "Failure").toBe(fails)
      // The control: until then it was held, so the check can tell.
      expect(lockedBefore).toBe(true)
      expect(closed).toBe(true)
      expect(keptOut).toBe(true)
    })
  }

  // A -shm left over can't mislead a database opened afterwards, whether it's rubbish or another database's.
  test("a stale -shm does no harm", async () => {
    const { r: other } = await newRoot(tempDir())
    const anothers = await ok(
      Effect.acquireUseRelease(
        Store.open(other.db),
        (st) =>
          Effect.map(st.sql.unsafe(`UPDATE api_keys SET name = 'in the other database'`).raw, () =>
            fs.readFileSync(other.db + "-shm")
          ),
        (st) => Effect.ignore(st.close)
      )
    )
    expect(anothers.length).toBeGreaterThan(0)
    for (const [name, body] of [
      ["rubbish", Buffer.from("rubbish!".repeat(4096))],
      ["another database's", anothers]
    ] as const) {
      const { r } = await newRoot(tempDir())
      await stoppedCleanly(r.db)
      fs.writeFileSync(r.db + "-shm", body, { mode: 0o600 })
      const keys = await keyCount(r.db)
      await takesAWrite(r.db)
      const written = await withStore(r.db, (st) =>
        Effect.gen(function* () {
          yield* st.sql.unsafe(`UPDATE api_keys SET name = 'written here'`).raw
          const n = yield* st.sql.unsafe(`SELECT COUNT(*) FROM api_keys WHERE name = 'written here'`).values
          return Number(n[0]?.[0])
        })
      )
      expect([name, written]).toEqual([name, keys])
      await wholeDatabase(r.db)
    }
  })

  // A backup's database is in rollback mode, however its root was. It can't need a -wal.
  test("a backup's database is not in WAL", async () => {
    const { r } = await newRoot(tempDir())
    const res = await create(r, false)
    expect(Store.inWAL(r.db)).toBe(true)
    const body = fs.readFileSync(await databaseIn(res.output))
    expect([body[18], body[19]]).toEqual([1, 1])
  })

  // The owner file beside a restored database is that database's, or isn't there.
  test("a restored root keeps no owner from before", async () => {
    const { r: from } = await newRoot(tempDir())
    const res = await create(from, false)
    const { r } = await newRoot(tempDir())
    await stoppedCleanly(r.db)
    const old = fs.readFileSync(r.db + "-wal-owner", "utf8")
    const done = await ok((await ok(stage(res.output, r.dir, true))).commit())
    expect(fs.readFileSync(join(done.beforeDir, "local-base.db-wal-owner"), "utf8")).toBe(old)
    if (!fs.existsSync(r.db + "-wal-owner")) return
    const now = fs.readFileSync(r.db + "-wal-owner", "utf8")
    const [first] = now.trim().split(/\s+/)
    const [oldFirst] = old.trim().split(/\s+/)
    expect(first).toBeDefined()
    expect(first).not.toBe(oldFirst)
    await takesAWrite(r.db)
  })
})

describe("a dry run", () => {
  // A dry run promises no row changed and nothing left behind.
  test("leaves a stopped root as it was", async () => {
    const { r } = await newRoot(tempDir())
    const older = await create(r, false)
    await stoppedCleanly(r.db)
    const before = tree(r.dir, "runtime", "logs")
    await ok(backup.create({ root: r, output: join(tempDir(), "x" + backup.EXTENSION), dryRun: true }))
    expect(tree(r.dir, "runtime", "logs")).toBe(before)
    ;(await ok(stage(older.output, r.dir, true))).discard()
    expect(tree(r.dir, "runtime", "logs")).toBe(before)
  })

  test("leaves a root a process was killed on as it was", async () => {
    const { r } = await newRoot(tempDir())
    const older = await create(r, false)
    crashWhileWriting(r.db, false, REVOKE_ALL_KEYS)
    const wal = fs.readFileSync(r.db + "-wal")
    const main = fs.readFileSync(r.db)
    await ok(backup.create({ root: r, output: join(tempDir(), "x" + backup.EXTENSION), dryRun: true }))
    const s = await ok(stage(older.output, r.dir, true))
    // It still sees the recent revocation, which `immutable` wouldn't.
    expect(s.report.revocationsKept).toBeGreaterThan(0)
    s.discard()
    expect(fs.readFileSync(r.db + "-wal").equals(wal)).toBe(true)
    expect(fs.readFileSync(r.db).equals(main)).toBe(true)
  })

  // A root that can't be written can still be backed up and looked at. Stopped, 0500 and 0400.
  test("works on a root that can't be written", async () => {
    const { r } = await newRoot(tempDir())
    const older = await create(r, false)
    await stoppedCleanly(r.db)
    for (const name of ["local-base.db", "local-base.db-wal-owner"]) {
      if (fs.existsSync(join(r.dir, name))) fs.chmodSync(join(r.dir, name), 0o400)
    }
    fs.chmodSync(r.dir, 0o500)
    try {
      await ok(
        backup.create({
          root: r,
          output: join(tempDir(), "x" + backup.EXTENSION),
          dryRun: true,
          excludeSecrets: true
        })
      )
      ;(await ok(stage(older.output, r.dir, true))).discard()
    } finally {
      fs.chmodSync(r.dir, 0o700)
    }
  })

  // A backup that isn't a dry run reads the root too, and leaves it as it found it.
  test("a backup leaves no working files behind", async () => {
    const { r } = await newRoot(tempDir())
    await stoppedCleanly(r.db)
    await create(r, false)
    noWorkingFilesBeside(r.db)
  })
})

// Restoring over a root has to compare with it whatever state its -shm is in. If that read failed, the
// comparison would be skipped as "can't be read", and a revoked key would come back with only a caution.
describe("an unusable -shm", () => {
  for (const [name, spoil] of [
    ["nonsense", (p: string) => fs.writeFileSync(p, "not a shared memory file ".repeat(2000), { mode: 0o600 })],
    ["empty", (p: string) => fs.writeFileSync(p, "", { mode: 0o600 })],
    ["unreadable", (p: string) => fs.writeFileSync(p, "x", { mode: 0o000 })]
  ] as const) {
    test(`doesn't skip the comparison: ${name}`, async () => {
      const { r } = await newRoot(tempDir())
      const older = await create(r, false)
      crashWhileWriting(r.db, false, REVOKE_ALL_KEYS)
      fs.rmSync(r.db + "-shm")
      spoil(r.db + "-shm")
      try {
        const s = await ok(stage(older.output, r.dir, true))
        s.discard()
        expect([s.report.revocationsKept > 0, s.report.cautions]).toEqual([true, s.report.cautions])
      } finally {
        if (fs.existsSync(r.db + "-shm")) fs.chmodSync(r.db + "-shm", 0o600)
      }
    })
  }
})
