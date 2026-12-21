// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/store: wal_test.go, busy_test.go, permissions_test.go, held_file_test.go, rollback_test.go.
 */
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Effect, Logger, References } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { heldCount } from "../../src/store/heldFile.ts"
import * as Store from "../../src/store/store.ts"
import { connect } from "../../src/store/sqlite.ts"
import { fileID } from "../../src/store/heldFile.ts"
import { fileToken, inWAL, walBelongs } from "../../src/store/walFiles.ts"
import {
  cleanUpAfterAll,
  close,
  exclusiveFromAnotherProcess,
  holdInAnotherProcess,
  inAnotherProcess,
  newPath,
  open,
  openReadOnly,
  run,
  runFailure,
  tempDir
} from "./helpers.ts"

cleanUpAfterAll()

const journalMode = async (st: Store.Store) =>
  (await run(st.sql<{ journal_mode: string }>`PRAGMA journal_mode`))[0]?.journal_mode

const fileHeaderMode = (path: string): number => {
  const b = fs.readFileSync(path)
  expect(b.length).toBeGreaterThanOrEqual(20)
  return b[18] ?? -1
}

const mode = (p: string) => fs.statSync(p).mode & 0o777

describe("write-ahead logging", () => {
  // The connection has the store's settings.
  test("the connection has its settings", async () => {
    const st = await open(newPath("x.db"))
    const one = async (pragma: string) => Object.values((await run(st.sql.unsafe(`PRAGMA ${pragma}`)))[0] ?? {})[0]
    expect([
      await journalMode(st),
      await one("busy_timeout"),
      await one("foreign_keys"),
      await one("journal_size_limit")
    ]).toEqual(["wal", 5000, 1, Store.WAL_SIZE_LIMIT])
    await close(st)
  })

  // Nothing re-pins the mode: a file switched away stays switched.
  test("nothing changes the mode back", async () => {
    const path = newPath("x.db")
    const st = await open(path)
    await run(st.sql`PRAGMA journal_mode=DELETE`)
    for (let i = 0; i < 20; i++) expect(await journalMode(st)).toBe("delete")
    expect(fs.existsSync(path + "-wal")).toBe(false)
    await close(st)
  })

  // A file in rollback mode converts at its first open and keeps its rows.
  test("open converts a rollback file", async () => {
    const path = newPath("x.db")
    let st = await open(path)
    await run(st.setSetting("before", "kept"))
    await run(st.sql`PRAGMA journal_mode=DELETE`)
    await close(st)
    expect(fileHeaderMode(path)).toBe(1)
    st = await open(path)
    expect(await journalMode(st)).toBe("wal")
    expect(await run(st.setting("before"))).toBe("kept")
    await close(st)
  })

  // Whatever mode a file claims when it arrives, a restored one say, the store picks.
  test("a file cannot choose the mode", async () => {
    const path = newPath("x.db")
    await close(await open(path))
    expect(fileHeaderMode(path)).toBe(2)
    for (const claim of [1, 2]) {
      const b = fs.readFileSync(path)
      b[18] = claim
      b[19] = claim
      fs.writeFileSync(path, b, { mode: 0o600 })
      const st = await open(path)
      expect([claim, await journalMode(st)]).toEqual([claim, "wal"])
      await close(st)
    }
  })

  // While something holds the database exclusively, as a restore does, opening it fails plainly at the
  // busy timeout: it doesn't hang, and it doesn't change the mode underneath.
  test("opening a database held exclusively fails plainly", async () => {
    const path = newPath("x.db")
    await close(await open(path))
    const holder = new Database(path)
    try {
      holder.run("PRAGMA busy_timeout = 100")
      holder.run("PRAGMA journal_mode=DELETE")
      holder.run("PRAGMA locking_mode=EXCLUSIVE")
      holder.run("BEGIN EXCLUSIVE")
      const started = Date.now()
      const err = await runFailure(Store.open(path))
      expect(Date.now() - started).toBeLessThan(15_000)
      expect(err._tag).toBe("InUseError")
      expect(err.message.startsWith("Another LocalBase process")).toBe(true)
      holder.run("ROLLBACK")
      expect((holder.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("delete")
    } finally {
      holder.close()
    }
  }, 20_000)

  // A clean close leaves a database complete in one file.
  test("closing leaves one file", async () => {
    const path = newPath("x.db")
    const st = await open(path)
    await run(st.setSetting("k", "v"))
    await close(st)
    for (const suffix of ["-wal", "-shm"]) expect([suffix, fs.existsSync(path + suffix)]).toEqual([suffix, false])
  })

  // writeFailed names what failed.
  test("writeFailed is never silent", async () => {
    const st = await open(newPath())
    const lines: Array<string> = []
    const logger = Logger.make(({ message, fiber }) => {
      lines.push(`${JSON.stringify(message)} ${JSON.stringify(fiber.getRef(References.CurrentLogAnnotations))}`)
    })
    await Effect.runPromise(
      st.writeFailed("session-touch", new Error("database is locked")).pipe(Effect.provide(Logger.layer([logger])))
    )
    await close(st)
    expect(lines.join("\n")).toContain("store.session-touch-write-failed")
    expect(lines.join("\n")).toContain("database is locked")
  })
})

describe("busy", () => {
  test("isBusy knows a locked database", async () => {
    const path = newPath()
    // Closed first: an open store holds its lock, so nothing else could take the database exclusively.
    await close(await open(path))
    const writer = new Database(path)
    // In write-ahead logging, a write lock doesn't stop a reader; holding the database in exclusive
    // locking mode, with a write in hand, does.
    writer.run("PRAGMA locking_mode=EXCLUSIVE")
    writer.run("BEGIN EXCLUSIVE")
    writer.run("CREATE TABLE IF NOT EXISTS busy_probe (x)")
    const reader = await run(connect(Store.dsn(path, "mode=ro"), true))
    reader.run("PRAGMA busy_timeout = 1")
    let readErr: unknown
    try {
      reader.query("SELECT COUNT(*) FROM sqlite_master").get()
    } catch (e) {
      readErr = e
    }
    expect(Store.isBusy(readErr)).toBe(true)
    expect(Store.isBusy(new Error("reading the settings", { cause: readErr }))).toBe(true)
    const busy = new Store.BusyError({ cause: readErr })
    expect(Store.isBusy(busy)).toBe(true)
    expect(busy.message).toContain("is busy")
    expect(busy.message).not.toContain("SQLITE_BUSY")
    expect(busy.message).not.toContain("locked")
    writer.run("ROLLBACK")
    writer.close() // exclusive locking mode keeps the lock until the connection goes
    let badErr: unknown
    try {
      reader.run("SELECT * FROM no_such_table")
    } catch (e) {
      badErr = e
    }
    expect(badErr).toBeDefined()
    expect(Store.isBusy(badErr)).toBe(false)
    expect(Store.isBusy(new Error("database is locked"))).toBe(false)
    expect(Store.isBusy(undefined)).toBe(false)
    reader.close()
  })

  // SQLITE_LOCKED is the other way a database can be held: a table in use by the same connection.
  test("isBusy knows a locked table", () => {
    const db = new Database(join(tempDir(), "locked.db"))
    db.run("CREATE TABLE t (x)")
    db.run("INSERT INTO t VALUES (1), (2), (3)")
    const stmt = db.prepare("SELECT x FROM t")
    const rows = stmt.iterate()
    expect(rows.next().done).toBe(false)
    let dropErr: unknown
    try {
      db.run("DROP TABLE t")
    } catch (e) {
      dropErr = e
    }
    expect((dropErr as { errno?: number } | undefined)?.errno).toBe(6) // otherwise this proves nothing
    expect(Store.isBusy(dropErr)).toBe(true)
    rows.return?.()
    stmt.finalize()
    db.close()
  })

  test("a ReadError says why in safe words", () => {
    expect(new Store.ReadError({ step: "x", cause: new Error("boom"), kind: Store.READ_PEAKS }).reason()).toBe(
      "the read failed"
    )
    expect(new Store.ReadError({ step: "x", cause: new Error("boom"), kind: Store.READ_PEAKS }).message).toBe("x: boom")
  })
})

describe("permissions", () => {
  // A fresh database is private, and so are the journal files SQLite makes beside it.
  test("the database is private", async () => {
    const old = process.umask(0o022)
    try {
      const path = newPath()
      const st = await open(path)
      expect(mode(path)).toBe(0o600)
      await run(st.sql`CREATE TABLE wal_check (id INTEGER)`)
      for (const suffix of ["-wal", "-shm"]) expect([suffix, mode(path + suffix)]).toEqual([suffix, 0o600])
      await close(st)
    } finally {
      process.umask(old)
    }
  })

  test("open tightens an existing database", async () => {
    const path = newPath()
    const st = await open(path)
    await run(st.sql`CREATE TABLE wal_check (id INTEGER)`)
    for (const suffix of ["", "-wal", "-shm"]) fs.chmodSync(path + suffix, 0o644)
    const again = await open(path)
    for (const suffix of ["", "-wal", "-shm"]) expect([suffix, mode(path + suffix)]).toEqual([suffix, 0o600])
    expect(await run(again.sql`SELECT count(*) AS n FROM wal_check`)).toEqual([{ n: 0 }])
    await close(again)
    await close(st)
  })

  test("open leaves a symlinked database's mode", async () => {
    const dir = tempDir()
    const target = join(dir, "real.db")
    await close(await open(target))
    fs.chmodSync(target, 0o640)
    const link = join(dir, "link.db")
    fs.symlinkSync(target, link)
    await close(await open(link))
    expect(mode(target)).toBe(0o640)
  })
})

describe("held files", () => {
  // A store attached to the database stays visibly attached to other processes, whatever else this
  // process reads. Without that, a restore's exclusive lock succeeds under a running gateway.
  test.each([
    ["a new database", false],
    ["a root with a token already", true]
  ])(
    "a process keeps its lock on the database: %s",
    async (_, reopened) => {
      const path = newPath()
      let st = await open(path)
      if (reopened) {
        await close(st)
        st = await open(path)
      }
      const refused = (when: string) =>
        expect([when, exclusiveFromAnotherProcess(path).split(":")[0]]).toEqual([when, "refused"])
      refused("after Open")
      await run(st.setSetting("x", "1"))
      refused("after a write")
      await close(await openReadOnly(path))
      refused("after an OpenReadOnly and Close")
      await close(await open(path))
      refused("after a second Open and Close")
      fileToken(path)
      expect(inWAL(path)).toBe(true)
      expect(walBelongs(path)).toBeUndefined()
      refused("after raw reads")
      await close(st)
      // The control: with nothing attached, it's granted, so "refused" above means something.
      expect(exclusiveFromAnotherProcess(path)).toBe("granted")
    },
    30_000
  )

  // A command opening and closing beside a running gateway mustn't take the gateway's -wal with it.
  test.each(["open and close", "read only and close"])(
    "a command closing beside a store leaves its writes: %s",
    async (action) => {
      const path = newPath()
      const st = await open(path)
      await run(st.setSetting("before", "1"))
      const walBefore = fileID(path + "-wal")
      expect(inAnotherProcess(path, action)).toBe("close: <nil>")
      expect(fileID(path + "-wal")).toBe(walBefore)
      await run(st.setSetting("after", "kept"))
      expect(inAnotherProcess(path, "read the setting")).toBe("setting: kept true <nil>")
      await close(st)
    },
    30_000
  )

  // This tests SQLite, not this code: with this process's lock lost, a guard in SQLite still keeps an
  // ordinary close elsewhere from deleting the -wal in use. On macOS, Bun uses the system's SQLite, which
  // still keeps another process's exclusive lock out after the raw close (observed, not documented),
  // so there the control below is refused and the rest shows the -wal survives all the same.
  test("SQLite's guard keeps a -wal when a lock is lost", async () => {
    const loseLock = (path: string) => fs.closeSync(fs.openSync(path, "r"))
    const probe = newPath()
    const held = await open(probe)
    loseLock(probe)
    const control = exclusiveFromAnotherProcess(probe)
    expect(process.platform === "darwin" ? control.startsWith("refused") : control === "granted").toBe(true)
    for (const action of ["open and close", "read only and close"]) {
      const path = newPath()
      const st = await open(path)
      await run(st.setSetting("before", "1"))
      loseLock(path)
      const wal = fileID(path + "-wal")
      expect([action, inAnotherProcess(path, action)]).toEqual([action, "close: <nil>"])
      expect([action, fileID(path + "-wal")]).toEqual([action, wal])
      await run(st.setSetting("after", "kept"))
      expect([action, inAnotherProcess(path, "read the setting")]).toEqual([action, "setting: kept true <nil>"])
      await close(st)
    }
    await close(held)
  }, 30_000)

  // Descriptors are let go with the last store, and a file put at the same path gets its own.
  test("held files follow the file and are let go", async () => {
    const before = heldCount()
    const path = newPath()
    const first = await open(path)
    const second = await open(path)
    expect(heldCount()).toBe(before + 1)
    await close(first)
    expect(heldCount()).toBe(before + 1)
    await close(second)
    expect(heldCount()).toBe(before)

    const a = await open(path)
    fs.renameSync(path, path + ".aside")
    const b = await open(path)
    expect(heldCount()).toBe(before + 2)
    await close(b)
    expect(heldCount()).toBe(before + 1)
    await close(a)

    const bad = newPath()
    fs.writeFileSync(bad, "not a database, long enough to be read as one and refused", { mode: 0o600 })
    const now = heldCount()
    await runFailure(Store.open(bad))
    expect(heldCount()).toBe(now)
  })
})

describe("rollback", () => {
  // An older version of LocalBase opens the database as SQLite does, with no record of whose -wal is
  // beside it. Killed with commits in its -wal, this version refuses that -wal until the record goes,
  // which is what a rollback does. Then it opens, with every write, including the older one's.
  test("an older version's crash opens once the record is gone", async () => {
    const path = newPath()
    let st = await open(path)
    await run(st.setSetting("newer", "kept"))
    await close(st)
    const older = await holdInAnotherProcess("older", [path], "WROTE")
    await older.kill()
    expect(fs.statSync(path + "-wal").size).toBeGreaterThan(0)
    const refused = await runFailure(Store.open(path))
    expect(refused._tag).toBe("WALRefusedError")
    await run(Store.forgetWALOwner(path))
    await run(Store.forgetWALOwner(path)) // a second time, with nothing to remove
    st = await open(path)
    expect(await run(st.setting("newer"))).toBe("kept")
    expect(await run(st.setting("older"))).toBe("kept")
    await close(st)
  }, 30_000)
})
