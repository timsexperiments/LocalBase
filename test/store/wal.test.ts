// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The database file: its journal mode, whose -wal is replayed, its locks, and who may read it. */
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { fileID, heldCount } from "../../src/store/heldFile.ts"
import * as Store from "../../src/store/store.ts"
import {
  fileToken,
  inWAL,
  OWNER_CLEAN_STOP,
  OWNER_SUFFIX,
  readOwner,
  TOKEN_OFFSET,
  walBelongs,
  writeOwner
} from "../../src/store/walFiles.ts"
import {
  cleanUpAfterAll,
  close,
  copyFile,
  crashedDatabase,
  exclusiveFromAnotherProcess,
  inAnotherProcess,
  known,
  newPath,
  open,
  openReadOnly,
  rootFiles,
  run,
  runFailure,
  stoppedDatabase,
  tempDir,
  withStore
} from "./helpers.ts"

cleanUpAfterAll()

const ALL_FILES = ["", "-wal", "-shm"]
const mode = (p: string) => fs.statSync(p).mode & 0o777

const dropToken = (path: string) => {
  const b = fs.readFileSync(path)
  b.fill(0, TOKEN_OFFSET, TOKEN_OFFSET + 4)
  fs.writeFileSync(path, b, { mode: 0o600 })
}

describe("the connection", () => {
  test(
    "has write-ahead logging, a busy timeout, foreign keys and a bounded -wal",
    withStore(async (st) => {
      const pragma = async (name: string) =>
        Object.values((await run(st.sql.unsafe<Record<string, unknown>>(`PRAGMA ${name}`)))[0] ?? {})[0]
      expect(
        await Promise.all(["journal_mode", "busy_timeout", "foreign_keys", "journal_size_limit"].map(pragma))
      ).toEqual(["wal", 5000, 1, Store.WAL_SIZE_LIMIT])
    })
  )

  test("a file cannot choose the journal mode, and keeps its rows; closing leaves one file", async () => {
    const path = await stoppedDatabase("delete")
    expect(inWAL(path)).toBe(false)
    expect(await known(path)).toBe("stored")
    expect(inWAL(path)).toBe(true)
    for (const suffix of ["-wal", "-shm"]) expect(fs.existsSync(path + suffix)).toBe(false)
  })

  test("a database held exclusively, as by a restore, is refused plainly and left in its mode", async () => {
    const path = await stoppedDatabase("delete")
    const holder = new Database(path)
    try {
      holder.run("PRAGMA locking_mode=EXCLUSIVE")
      holder.run("BEGIN EXCLUSIVE")
      const err = await runFailure(Store.open(path))
      expect(err._tag).toBe("InUseError")
      expect(err.message).toStartWith("Another LocalBase process")
      holder.run("ROLLBACK")
      expect(holder.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" })
    } finally {
      holder.close()
    }
  }, 20_000)
})

describe("a -wal with commits in it", () => {
  /** The refusal's text, written out so that a change to it shows. */
  const refusal = (path: string) =>
    `${path}-wal holds writes that may belong to a different copy of this database, so LocalBase didn't open it: ` +
    `replaying them could replace or damage this database. If they don't belong here, move ${path}-wal somewhere safe ` +
    `and try again. If they do, as after copying a whole root, remove ${path}-wal-owner and try again. ` +
    `Removing ${path}-wal-owner is safe only then.`

  /** A crashed database with the owner file a real root would have. */
  const crashedWithOwner = async () => {
    const path = await crashedDatabase()
    writeOwner(path, { token: fileToken(path), wal: fileID(path + "-wal") })
    return path
  }
  const overwrite = async (path: string) => copyFile(await stoppedDatabase(), path)

  test.each<[string, (path: string) => Promise<void> | void]>([
    ["overwritten in place", overwrite],
    [
      "replaced by another file",
      async (path) => {
        fs.renameSync(path, join(tempDir(), "kept.db"))
        await overwrite(path)
      }
    ],
    [
      "given another's owner file",
      async (path) => copyFile((await crashedWithOwner()) + OWNER_SUFFIX, path + OWNER_SUFFIX)
    ],
    ["stopped cleanly", () => {}],
    ["recorded with another -wal", (path) => writeOwner(path, { token: fileToken(path), wal: "1:1" })],
    [
      "overwritten by one from before tokens",
      async (path) => {
        await overwrite(path)
        dropToken(path)
      }
    ]
  ])("is not replayed into a database that was %s", async (_, change) => {
    const path = await stoppedDatabase()
    await change(path)
    copyFile((await crashedDatabase()) + "-wal", path + "-wal")
    const before = rootFiles(dirname(path))
    for (const opener of [Store.open, Store.openReadOnly])
      expect((await runFailure(opener(path))).message).toBe(refusal(path))
    expect(rootFiles(dirname(path))).toBe(before)
    fs.renameSync(path + "-wal", join(tempDir(), "kept-wal"))
    await close(await open(path))
  })

  test("is not replayed into a different database put in its own one's place", async () => {
    const path = await crashedWithOwner()
    await overwrite(path)
    await runFailure(Store.open(path))
  })

  const copyRoot = (path: string) => {
    const to = newPath()
    for (const name of fs.readdirSync(dirname(path))) copyFile(join(dirname(path), name), join(dirname(to), name))
    return to
  }

  test("is replayed in a root that moved; a copied root needs its owner file removed first", async () => {
    const path = await crashedWithOwner()
    const copied = copyRoot(path)
    await runFailure(Store.open(copied))
    fs.unlinkSync(copied + OWNER_SUFFIX)
    expect(await known(copied)).toBe("only in the wal")
    const moved = join(tempDir(), "moved")
    fs.renameSync(dirname(path), moved)
    expect(await known(join(moved, "local-base.db"))).toBe("only in the wal")
  })

  test("with no record of whose it is, is replayed and not claimed", async () => {
    const path = await crashedDatabase()
    const st = await open(path)
    expect(fs.existsSync(path + OWNER_SUFFIX)).toBe(false)
    await close(st)
    expect(await known(path)).toBe("only in the wal")
  })

  test("a root copied after a clean stop opens", async () => {
    expect(await known(copyRoot(await stoppedDatabase()))).toBe("stored")
  })
})

describe("the owner record", () => {
  test("names the database's one token, its -wal while open, and a clean stop only by the last to close", async () => {
    const path = newPath()
    const st = await open(path)
    const token = fileToken(path)
    expect(token).not.toBe(0)
    const whileOpen = { token, wal: fileID(path + "-wal") }
    expect(readOwner(path)).toEqual(whileOpen)
    await close(await open(path))
    expect(readOwner(path)).toEqual(whileOpen)
    await close(st)
    expect(readOwner(path)).toEqual({ token, wal: OWNER_CLEAN_STOP })
    expect(fileToken(await stoppedDatabase())).not.toBe(token)
  })

  test.each<[string, (path: string) => Promise<void> | void]>([
    ["from before tokens", (path) => (dropToken(path), fs.unlinkSync(path + OWNER_SUFFIX))],
    ["restored without its record", (path) => fs.unlinkSync(path + OWNER_SUFFIX)],
    ["replaced after a clean stop", async (path) => copyFile(await stoppedDatabase(), path)]
  ])("is made to match a database %s", async (_, change) => {
    const path = await stoppedDatabase()
    await change(path)
    const had = fileToken(path)
    expect(await known(path)).toBe("stored")
    expect(fileToken(path)).not.toBe(0)
    if (had !== 0) expect(fileToken(path)).toBe(had)
    expect(readOwner(path).token).toBe(fileToken(path))
  })

  test.each(["+123 stopped", "-1 stopped", "123"])("%p is refused", (text) => {
    const path = newPath()
    fs.writeFileSync(path + OWNER_SUFFIX, text)
    expect(() => readOwner(path)).toThrow("the owner file can't be read")
  })
})

describe("permissions", () => {
  test("a new database and its journal files are private, and an existing one is made so", async () => {
    const umask = process.umask(0o022)
    try {
      const path = newPath()
      const st = await open(path)
      await run(st.setSetting("known", "stored"))
      const modes = () => ALL_FILES.map((suffix) => mode(path + suffix))
      expect(modes()).toEqual([0o600, 0o600, 0o600])
      for (const suffix of ALL_FILES) fs.chmodSync(path + suffix, 0o644)
      const again = await open(path)
      expect(modes()).toEqual([0o600, 0o600, 0o600])
      await close(again)
      await close(st)
    } finally {
      process.umask(umask)
    }
  })

  test("a symlinked database keeps its mode", async () => {
    const target = await stoppedDatabase()
    fs.chmodSync(target, 0o640)
    const link = newPath()
    fs.symlinkSync(target, link)
    await close(await open(link))
    expect(mode(target)).toBe(0o640)
  })
})

describe("locks", () => {
  test.each(["new", "reopened"])(
    "a %s store stays attached to other processes, whatever else this one opens or reads",
    async (kind) => {
      const path = kind === "new" ? newPath() : await stoppedDatabase()
      const st = await open(path)
      const others: Record<string, () => unknown> = {
        "after opening": () => {},
        "after a write": () => run(st.setSetting("x", "1")),
        "after a read-only open": async () => close(await openReadOnly(path)),
        "after a second open": async () => close(await open(path)),
        "after raw reads": () => [fileToken(path), inWAL(path), walBelongs(path)]
      }
      for (const [when, act] of Object.entries(others)) {
        await act()
        expect([when, exclusiveFromAnotherProcess(path)]).toEqual([when, expect.stringContaining("refused")])
      }
      await close(st)
      expect(exclusiveFromAnotherProcess(path)).toBe("granted")
    },
    30_000
  )

  test.each(["open and close", "read only and close"])(
    "another process's %s leaves this one's -wal and writes",
    async (action) => {
      const path = newPath()
      await withStore(async (st) => {
        await run(st.setSetting("before", "1"))
        const wal = fileID(path + "-wal")
        expect(inAnotherProcess(path, action)).toBe("close: ok")
        expect(fileID(path + "-wal")).toBe(wal)
        await run(st.setSetting("after", "kept"))
        expect(inAnotherProcess(path, "read the setting")).toBe("setting: kept true ok")
      }, path)()
    },
    30_000
  )

  test("stores on one file share a descriptor, let go with the last; a file put in its place gets its own", async () => {
    const before = heldCount()
    const held = () => heldCount() - before
    const path = newPath()
    const first = await open(path)
    const second = await open(path)
    expect(held()).toBe(1)
    await close(first)
    expect(held()).toBe(1)
    fs.renameSync(path, path + ".aside")
    const other = await open(path)
    expect(held()).toBe(2)
    await close(other)
    await close(second)
    const bad = newPath()
    fs.writeFileSync(bad, "not a database, long enough to be read as one and refused", { mode: 0o600 })
    await runFailure(Store.open(bad))
    expect(held()).toBe(0)
  })

  test("nothing outside the store opens the database file itself: closing it would drop the locks", () => {
    const src = join(import.meta.dir, "../../src")
    const opens =
      /\b(?:openSync|readFileSync|writeFileSync|create(?:Read|Write)Stream|Bun\.file)\(.*(?:\bdbPath\b|\bdatabase\b|\.db\b)/
    const files = fs.readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"))
    const found = files.filter((f) => !f.startsWith("store/") && opens.test(fs.readFileSync(join(src, f), "utf8")))
    expect(found).toEqual([])
  })

  const errorOf = (act: () => unknown): unknown => {
    try {
      act()
    } catch (e) {
      return e
    }
    throw new Error("it succeeded")
  }

  test("isBusy knows a held database and a held table, and nothing else", async () => {
    const path = await stoppedDatabase()
    const holder = new Database(path)
    holder.run("PRAGMA locking_mode=EXCLUSIVE")
    holder.run("BEGIN EXCLUSIVE")
    const reader = new Database(path)
    reader.run("PRAGMA busy_timeout = 1")
    const locked = errorOf(() => reader.query("SELECT COUNT(*) FROM sqlite_master").get())
    holder.close()
    const missing = errorOf(() => reader.query("SELECT * FROM no_such_table").get())
    reader.close()

    const db = new Database(":memory:")
    db.run("CREATE TABLE t AS SELECT 1 AS x UNION SELECT 2")
    const rows = db.prepare("SELECT x FROM t").iterate()
    rows.next()
    const tableInUse = errorOf(() => db.run("DROP TABLE t"))
    rows.return?.()
    db.close()

    const busy = new Store.BusyError({ cause: locked })
    for (const e of [locked, tableInUse, busy, new Error("reading the settings", { cause: locked })])
      expect(Store.isBusy(e)).toBe(true)
    for (const e of [missing, new Error("database is locked"), undefined]) expect(Store.isBusy(e)).toBe(false)
    expect(busy.message).toContain("is busy")
    expect(busy.message).not.toMatch(/SQLITE_BUSY|locked/)
  })
})
