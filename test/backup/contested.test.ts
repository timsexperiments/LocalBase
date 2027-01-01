// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Other processes on the same root: what changes while a restore asks, who holds the database, and what they write. */
import { Database } from "bun:sqlite"
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import * as backup from "../../src/backup/backup.ts"
import { Refused, stage, undo } from "../../src/backup/backup.ts"
import { SOMEONE_ELSE_HOLDS_IT } from "../../src/backup/commit.ts"
import { closeConn, isBusy, openReadOnly } from "../../src/backup/db.ts"
import { bindingKeys } from "../../src/backup/issuers.ts"
import { journalPath } from "../../src/backup/journal.ts"
import { readComparedKeys } from "../../src/backup/restoreCompare.ts"
import { readComparedUsers } from "../../src/backup/people.ts"
import { databaseSecrets, copyDatabase, selectedModels } from "../../src/backup/secrets.ts"
import { plain } from "../../src/secrets/vault.ts"
import { init as initRoot, open as openRoot } from "../../src/root/root.ts"
import * as Store from "../../src/store/store.ts"
import {
  backedUpRoot,
  cleanUpAfterAll,
  committing,
  countOn,
  create,
  databaseIn,
  during,
  fail,
  goodBackup,
  holdLock,
  holdLockNow,
  idleStore,
  inRollbackMode,
  keysNamed,
  killIdle,
  leftovers,
  newRoot,
  ok,
  onRootDB,
  prepareLiveRead,
  releaseHeld,
  REVOKE_ALL_KEYS,
  shortBusyWaits,
  spawnProcess,
  staged,
  tempDir,
  text,
  tree,
  triesForTheLock,
  wholeDatabase
} from "./helpers.ts"
import { HEAVY_WORK_MS } from "../timeouts.ts"

setDefaultTimeout(HEAVY_WORK_MS)

cleanUpAfterAll()
afterEach(async () => {
  releaseHeld()
  await killIdle()
})

type Staged = Pick<Awaited<ReturnType<typeof staged>>, "r" | "s">

/** Commits what must be refused before anything is touched, and says why it was. */
const stopped = async ({ r, s }: Staged) => {
  const before = tree(r.dir, "runtime")
  const err = await fail(s.commit())
  expect(err).toBeInstanceOf(Refused)
  expect(tree(r.dir, "runtime")).toBe(before)
  expect(fs.existsSync(journalPath(r.dir))).toBe(false)
  return text(err)
}

const HIDE_PERMISSIONS = `ALTER TABLE auth_role_permissions RENAME COLUMN permission TO granted`

describe("what changed since the report stops a restore, and names it:", () => {
  const ADD_KEY = `INSERT INTO api_keys (id, name, prefix, key_hash, scopes, created_at, last_rotated_at)
    SELECT 'key_new', name, 'p2', 'h2', scopes, created_at, last_rotated_at FROM api_keys LIMIT 1`
  test.each([
    ["a key revoked", REVOKE_ALL_KEYS, "API keys"],
    ["a key rotated", `UPDATE api_keys SET key_hash = 'another', last_rotated_at = 'now'`, "API keys"],
    ["a key given an expiry", `UPDATE api_keys SET expires_at = '2099-01-01T00:00:00.000Z'`, "API keys"],
    ["a key given another permission", `UPDATE api_keys SET scopes = '["keys:manage"]'`, "API keys"],
    ["a key removed", `DELETE FROM api_keys`, "API keys"],
    ["a key added", ADD_KEY, "API keys"],
    ["a user disabled", `UPDATE auth_users SET status = 'disabled'`, "users"],
    [
      "a user added",
      `INSERT INTO auth_users (id, status, created_at, updated_at) VALUES ('user-2', 'active', 'x', 'x')`,
      "users"
    ],
    [
      "a role added",
      `INSERT INTO auth_roles (id, name, description, created_at, updated_at) VALUES ('r', 'r', 'r', 'x', 'x')`,
      "roles"
    ]
  ])("%s", async (_, change, says) => {
    const set = await staged()
    await onRootDB(set.r.db, change)
    const said = await stopped(set)
    expect(said).toStartWith("This root changed while this waited: ")
    expect(said).toContain(says)
    await ok(openRoot(set.r.dir))
    expect(text(await fail(undo(set.r.dir)))).toContain("no unfinished restore")
  })

  test("the sign-in settings", async () => {
    const set = await staged()
    const path = join(set.r.dir, "ui-access.json")
    fs.writeFileSync(path, fs.readFileSync(path, "utf8").replaceAll("accounts.example.com", "other.example.com"))
    expect(await stopped(set)).toMatch(/changed while this waited.*sign-in/s)
  })

  test("settings in a root that had none", async () => {
    const target = await ok(initRoot(join(tempDir(), "target")))
    const s = await ok(stage(await goodBackup(), target.dir, true))
    await onRootDB(target.db)
    expect(text(await fail(s.commit()))).toContain("changed while this waited")
  })

  test("the database deleted, which isn't made again", async () => {
    const set = await staged()
    fs.rmSync(set.r.db)
    expect(await stopped(set)).toContain("can't be read now")
  })

  test("a key revoked in a root the report could only partly read", async () => {
    const { r, res } = await backedUpRoot()
    await onRootDB(r.db, HIDE_PERMISSIONS)
    const s = await ok(stage(res.output, r.dir, true))
    await onRootDB(r.db, REVOKE_ALL_KEYS)
    expect(await stopped({ r, s })).toMatch(/changed while this waited.*API keys/s)
  })
})

test("a partly unreadable root that didn't change is restored", async () => {
  const { r, res } = await backedUpRoot()
  await onRootDB(r.db, HIDE_PERMISSIONS)
  await ok((await ok(stage(res.output, r.dir, true))).commit())
  await wholeDatabase(r.db)
})

describe("a restore stops while another process", () => {
  test("holds the database, and leaves that process's files", async () => {
    const set = await staged()
    set.s.opts = shortBusyWaits(0)
    holdLockNow(set.r.db)
    fs.writeFileSync(set.r.db + "-journal", "", { mode: 0o600 })
    expect(await stopped(set)).toBe(SOMEONE_ELSE_HOLDS_IT)
  })

  test("keeps the database in write-ahead logging", async () => {
    const set = await staged()
    set.s.opts = { leaveWAL: "PRAGMA journal_mode" } // Answers with the mode it's in, and changes nothing.
    expect(await stopped(set)).toBe(SOMEONE_ELSE_HOLDS_IT)
    expect(Store.inWAL(set.r.db)).toBe(true)
  })

  test.each(["is killed", "closes after a third process writes"])(
    "has it open, however idle, and keeps what that process wrote before and after: it %s",
    async (ends) => {
      const { r, s } = await staged()
      s.opts = shortBusyWaits(200)
      const other = idleStore(r.db)
      expect(other.write("key", "written before")).toBe("wrote: ok")
      expect(text(await fail(s.commit()))).toBe(SOMEONE_ELSE_HOLDS_IT)
      expect(fs.existsSync(journalPath(r.dir))).toBe(false)
      expect(fs.statSync(r.db + "-wal").size).toBeGreaterThan(0)
      expect(other.write("row", "first")).toBe("wrote: ok")
      const rows = ["first"]
      if (ends === "is killed") await other.kill()
      else {
        const third = idleStore(r.db)
        expect(third.write("row", "second")).toBe("wrote: ok")
        rows.push("second")
        await other.stop()
        await third.stop()
      }
      await wholeDatabase(r.db)
      expect(await keysNamed(r.db, "written before")).toBeGreaterThan(0)
      for (const row of rows) {
        expect([row, await countOn(r.db, "SELECT COUNT(*) FROM written WHERE value = ?", [row])]).toEqual([row, 1])
      }
    }
  )
})

describe("while a restore has the database", () => {
  /** A write that was refused is in neither the restored database nor the one moved aside. */
  const inNeither = async (dbPath: string, came: unknown, name: string) => {
    const { beforeDir } = came as { readonly beforeDir: string }
    for (const path of [dbPath, join(beforeDir, "local-base.db")]) {
      expect([path, await keysNamed(path, name)]).toEqual([path, 0])
    }
  }

  test("nothing writes between the comparison and the move", async () => {
    const set = await staged()
    let attempt: unknown = "never tried"
    const { came } = await committing(
      set,
      during("switched", () => {
        const late = new Database(set.r.db)
        try {
          late.run("PRAGMA busy_timeout = 0")
          late.run(`UPDATE api_keys SET name = 'written between'`)
          attempt = "succeeded"
        } catch (e) {
          attempt = e
        } finally {
          late.close()
        }
      })
    )
    expect(isBusy(attempt)).toBe(true)
    await inNeither(set.r.db, came, "written between")
  })

  test("a write that waits through the move fails, and isn't lost silently", async () => {
    const { r } = await newRoot()
    inRollbackMode(r.db) // Its connections take no lock until they're used, so one can be open here.
    const s = await ok(stage(await goodBackup(), r.dir, true))
    const [go, trying] = [join(tempDir(), "go"), join(tempDir(), "trying")]
    const writer = spawnProcess("late-writer", r.db, go, trying)
    await writer.says("ready")
    const { came } = await committing(
      { r, s },
      during("before", () => {
        fs.writeFileSync(go, "")
        for (let i = 0; i < 5000 && !fs.existsSync(trying); i++) Bun.sleepSync(1)
        Bun.sleepSync(50)
      })
    )
    const said = await writer.says("wrote: ")
    await writer.exited
    expect(said).not.toContain("wrote: ok")
    await inNeither(r.db, came, "written during the move")
  })

  // Closing any descriptor on a file drops this process's locks on it.
  test("reading the file raw doesn't cost it the lock", async () => {
    const set = await staged()
    let got = "never tried"
    await committing(
      set,
      during("before", () => {
        Store.inWAL(set.r.db)
        got = triesForTheLock(set.r.db)
      })
    )
    expect(got).toMatch(/locked|busy/)
  })
})

describe("a busy database", () => {
  const WAIT = 200
  /** Less than a real backup waits for one busy database, so a test fails if WAIT is ignored. */
  const NO_LONGER = 5000
  /** Only the wait counts: a slow machine may take long to make the root. */
  const inTime = async <A>(attempt: () => Promise<A>): Promise<A> => {
    const began = performance.now()
    const got = await attempt()
    expect(performance.now() - began).toBeLessThan(NO_LONGER)
    return got
  }

  test("is never read as an empty one", async () => {
    const { r } = await newRoot()
    holdLock(r.db)
    const opts = shortBusyWaits(0)
    const conn = await ok(openReadOnly(r.db, opts))
    const reads = {
      "reading the settings:": databaseSecrets(r.db, opts, plain),
      "reading the models:": selectedModels(r.db, opts),
      "copying the database:": copyDatabase(r.db, join(tempDir(), "copy.db"), tempDir(), false, opts, plain)
    }
    for (const [says, read] of Object.entries(reads)) {
      const err = await fail<unknown, unknown>(read)
      expect([says, isBusy(err), text(err).startsWith(says)]).toEqual([says, true, true])
    }
    for (const read of [readComparedKeys(conn.sql), readComparedUsers(conn.sql), bindingKeys(conn.sql)]) {
      expect(isBusy(await fail<unknown, unknown>(read))).toBe(true)
    }
    await ok(closeConn(conn))
  })

  test("is waited out by a backup and by a restore", async () => {
    const { r, res } = await backedUpRoot()
    setTimeout(holdLock(r.db), 50)
    const waited = await create(r, false, shortBusyWaits(30_000))
    await wholeDatabase(await databaseIn(waited.output))
    expect(waited.manifest.rowsLeftOut).toEqual(res.manifest.rowsLeftOut)
    setTimeout(holdLock(r.db), 50)
    const s = await ok(stage(res.output, r.dir, true, [], shortBusyWaits(30_000)))
    s.discard()
    expect(s.report.cautions.join()).not.toContain("can't be read")
  })

  test("that stays busy stops both, with a command to run again that survives a quote in the path", async () => {
    const parent = join(tempDir(), "it's")
    const { r, res } = await backedUpRoot(parent)
    holdLock(r.db)
    const before = tree(r.dir, "runtime")
    const was = leftovers(parent)
    const quoted = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`
    const output = join(tempDir(), "x" + backup.EXTENSION)
    const opts = shortBusyWaits(WAIT)
    const options = { root: r, output, excludeSecrets: true, opts }
    const again = `--exclude-secrets --output '${output}'`
    for (const [attempt, retry] of [
      [backup.create({ ...options, dryRun: true }), `backup --dry-run ${again}`],
      [backup.create({ ...options, dryRun: false }), `backup ${again}`],
      [stage(res.output, r.dir, true, [], opts), `restore --replace ${quoted(res.output)}`]
    ] as const) {
      const said = text(await inTime(() => fail<unknown, unknown>(attempt)))
      expect(said).toContain(`local-base --root ${quoted(r.dir)} ${retry}`)
      expect(said).toMatch(/is busy.*Try again/s)
      expect(said).not.toMatch(/database is locked|SQLITE_BUSY/)
    }
    expect([fs.existsSync(output), tree(r.dir, "runtime"), leftovers(parent)]).toEqual([false, before, was])
  })

  test("that turns busy between the report's reads stops a restore", async () => {
    const { r, res } = await backedUpRoot()
    prepareLiveRead(r.db) // With a -shm there it's the root's own file that's read, and not a private copy.
    const opts = { ...shortBusyWaits(WAIT), targetRead: () => void holdLockNow(r.db) }
    const err = await inTime(() => fail(stage(res.output, r.dir, true, [], opts)))
    expect([err instanceof Refused, text(err)]).toEqual([true, expect.stringContaining("is busy")])
  })
})

describe("a backup beside a writer", () => {
  test.each([
    ["write-ahead logging", false, "local-base.db-wal"],
    ["a rollback journal", true, "local-base.db-journal"]
  ])("holds only what it finished, and lists its working file: %s", async (_, rollback, working) => {
    const { r } = await newRoot()
    if (rollback) inRollbackMode(r.db)
    const writer = new Database(r.db)
    try {
      writer.run("PRAGMA busy_timeout = 5000")
      writer.run("BEGIN")
      writer.run(`UPDATE api_keys SET name = 'not finished'`)
      const res = await create(r, false)
      expect(res.manifest.notIncluded.filter((n) => n.what === working)).toEqual([
        expect.objectContaining({ unknown: false, why: expect.stringMatching(/./) })
      ])
      expect(await keysNamed(await databaseIn(res.output), "not finished")).toBe(0)
    } finally {
      writer.run("ROLLBACK")
      writer.close()
    }
  })

  test("that never stops is whole", async () => {
    const { r, res } = await backedUpRoot()
    const contents = ({ manifest: m }: typeof res) => [m.schema, m.modelsToInstall, m.rowsLeftOut, m.secretNames]
    const writer = spawnProcess("busy-writer", r.db)
    try {
      await writer.says("writing")
      for (let i = 0; i < 3; i++) {
        const during = await create(r, false)
        expect(contents(during)).toEqual(contents(res))
        await wholeDatabase(await databaseIn(during.output))
      }
    } finally {
      writer.kill("SIGKILL")
      await writer.exited
    }
  }, 60_000)
})
