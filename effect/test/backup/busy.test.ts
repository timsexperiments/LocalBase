// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A busy database: never read as empty, waited out, and given up on at its wait (busy_test.go,
 * busy_bounds_test.go, issuers_busy_test.go).
 */
import { Database } from "bun:sqlite"
import { afterEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import * as backup from "../../src/backup/backup.ts"
import { Refused } from "../../src/backup/backup.ts"
import { SOMEONE_ELSE_HOLDS_IT } from "../../src/backup/commit.ts"
import { isBusy, openReadOnly, closeConn } from "../../src/backup/db.ts"
import { bindingKeys, returningBindings } from "../../src/backup/issuers.ts"
import { BUSY_WAIT_LIMIT_MS, busyWaitFor, READ_BUSY_MILLIS_LIMIT, readBusyMillisFor } from "../../src/backup/options.ts"
import { stage } from "../../src/backup/restore.ts"
import { readComparedKeys, readComparedUsers } from "../../src/backup/restoreCompare.ts"
import {
  appliedMigrations,
  configSecrets,
  copyDatabase,
  presentRows,
  selectedModels
} from "../../src/backup/secrets.ts"
import {
  cleanUpAfterAll,
  create,
  databaseIn,
  fail,
  holdLock,
  holdLockNow,
  leftovers,
  newRoot,
  ok,
  prepareLiveRead,
  releaseHeld,
  shortBusyWaits,
  tempDir,
  text,
  tree,
  wholeDatabase
} from "./helpers.ts"

cleanUpAfterAll()
afterEach(releaseHeld)

const stageOver = async (file: string, target: string) => ok(stage(file, target, true))

describe("a busy database", () => {
  test("the waits are five and sixty seconds", () => {
    expect([readBusyMillisFor({}), busyWaitFor({})]).toEqual([5000, 60_000])
    expect([READ_BUSY_MILLIS_LIMIT, BUSY_WAIT_LIMIT_MS]).toEqual([5000, 60_000])
    const o = { busyWait: 1000, readBusyMillis: 7 }
    expect([busyWaitFor(o), readBusyMillisFor(o)]).toEqual([1000, 7])
  })

  // A read that couldn't happen must say so, and never answer as if it had read an empty database.
  test("is never read as empty", async () => {
    const { r } = await newRoot(tempDir())
    holdLock(r.db)
    const o = shortBusyWaits(0)
    const reads: Record<string, () => Promise<unknown>> = {
      "reading the settings": () => fail(configSecrets(r.db, o)),
      "reading the migrations": () => fail(appliedMigrations(r.db, o)),
      "reading the tables": () => fail(presentRows(r.db, o)),
      "reading the models": () => fail(selectedModels(r.db, o))
    }
    for (const [name, read] of Object.entries(reads)) {
      const err = await read()
      expect([name, isBusy(err), text(err).startsWith(name + ":")]).toEqual([name, true, true])
    }
    const target = await ok(openReadOnly(r.db, o))
    try {
      expect(isBusy(await fail(readComparedKeys(target.sql)))).toBe(true)
      expect(isBusy(await fail(readComparedUsers(target.sql)))).toBe(true)
    } finally {
      await ok(closeConn(target))
    }
  })

  // A root's bindings decide who can sign in, so a busy moment must not read as having none.
  test("bindings are never read as none", async () => {
    const { r } = await newRoot(tempDir())
    const stagedCopy = join(tempDir(), "staged.db")
    fs.copyFileSync(r.db, stagedCopy)
    const quiet = await ok(openReadOnly(stagedCopy, {}))
    holdLock(r.db)
    const target = await ok(openReadOnly(r.db, shortBusyWaits(0)))
    try {
      expect(isBusy(await fail(bindingKeys(target.sql)))).toBe(true)
      expect(isBusy(await fail(returningBindings(quiet.sql, target.sql)))).toBe(true)
    } finally {
      await ok(closeConn(target))
      await ok(closeConn(quiet))
    }
  })

  test("a backup waits it out", async () => {
    const { r } = await newRoot(tempDir())
    const want = (await create(r, false)).manifest
    const release = holdLock(r.db)
    setTimeout(release, 300)
    const res = await create(r, false, shortBusyWaits(30_000))
    await wholeDatabase(await databaseIn(res.output))
    const got = res.manifest
    expect([got.migrations, got.modelsToInstall, got.rowsLeftOut, got.secretNames]).toEqual([
      want.migrations,
      want.modelsToInstall,
      want.rowsLeftOut,
      want.secretNames
    ])
  })

  test("a backup of a database that stays busy says so", async () => {
    const parent = tempDir()
    const { r } = await newRoot(parent)
    holdLock(r.db)
    const before = tree(r.dir, "runtime")
    for (const dryRun of [true, false]) {
      const output = join(tempDir(), "x" + backup.EXTENSION)
      const said = text(
        await fail(backup.create({ root: r, output, dryRun, excludeSecrets: true, opts: shortBusyWaits(100) }))
      )
      expect(fs.existsSync(output)).toBe(false)
      let retry = `local-base --root '${r.dir}' backup`
      if (dryRun) retry += " --dry-run"
      retry += ` --exclude-secrets --output '${output}'`
      expect(said).toContain(retry)
      expect(said).toContain("is busy")
      expect(said).toContain("Try again")
      expect(said).not.toContain("' stop")
      expect(said).not.toContain("database is locked")
      expect(said).not.toContain("SQLITE_BUSY")
      expect(said).toContain("reading the settings")
    }
    expect(tree(r.dir, "runtime")).toBe(before)
    expect(leftovers(parent)).toEqual([])
  })

  // A busy root isn't an unreadable one. Reading it as unreadable would skip the comparison, and a revoked
  // key would come back, with only a caution to say so.
  test("a restore over it refuses", async () => {
    const { r } = await newRoot(tempDir())
    const res = await create(r, false)
    holdLock(r.db)
    const before = tree(r.dir, "runtime")
    const err = await fail(stage(res.output, r.dir, true, [], shortBusyWaits(100)))
    expect(err).toBeInstanceOf(Refused)
    expect(text(err)).toContain("is busy")
    expect(text(err)).toContain("Try again")
    expect(text(err)).toContain(`local-base --root '${r.dir}' restore --replace '${res.output}'`)
    expect(text(err)).not.toContain("database is locked")
    expect(tree(r.dir, "runtime")).toBe(before)
  })

  test("a restore waits it out", async () => {
    const { r } = await newRoot(tempDir())
    const res = await create(r, false)
    const release = holdLock(r.db)
    setTimeout(release, 300)
    const s = await ok(stage(res.output, r.dir, true, [], shortBusyWaits(30_000)))
    s.discard()
    expect(s.report.cautions.filter((c) => c.includes("can't be read"))).toEqual([])
  })

  // The reads can all pass and a writer still arrive just before the copy, so the copy has its own test.
  test("a copy waits it out", async () => {
    const { r } = await newRoot(tempDir())
    const release = holdLock(r.db)
    setTimeout(release, 300)
    const to = join(tempDir(), "copy.db")
    await ok(copyDatabase(r.db, to, tempDir(), false, shortBusyWaits(30_000)))
    await wholeDatabase(to)
  })

  test("a copy of a database that stays busy says where", async () => {
    const { r } = await newRoot(tempDir())
    holdLock(r.db)
    const to = join(tempDir(), "copy.db")
    const err = await fail(copyDatabase(r.db, to, tempDir(), false, shortBusyWaits(100)))
    expect(isBusy(err)).toBe(true)
    expect(text(err)).toStartWith("copying the database:")
    expect(fs.existsSync(to)).toBe(false)
  })

  // The first read can pass and a writer arrive just after it. Reading the root's keys or users then must
  // not look like finding none.
  test("a restore that turns busy partway refuses", async () => {
    const { r } = await newRoot(tempDir())
    const res = await create(r, false)
    // A -shm is there, so this reads the root's own file. A private copy can't turn busy.
    prepareLiveRead(r.db)
    const err = await fail(
      stage(res.output, r.dir, true, [], { ...shortBusyWaits(100), targetRead: () => void holdLockNow(r.db) })
    )
    expect(err).toBeInstanceOf(Refused)
    expect(text(err)).toContain("is busy")
  })

  // An older database has no models to list, and that is the one failure that means "none".
  test("the selected models of an older database are none", async () => {
    const path = join(tempDir(), "older.db")
    const db = new Database(path)
    db.run("CREATE TABLE unrelated (x)")
    db.close()
    expect(await ok(selectedModels(path, {}))).toEqual([])
  })

  // A path can hold a quote, and the command to run again still has to work when pasted.
  test("the command to run again survives a quote in the path", async () => {
    const { r } = await newRoot(join(tempDir(), "it's"))
    holdLock(r.db)
    const said = text(await fail(backup.create({ root: r, dryRun: true, opts: shortBusyWaits(100) })))
    expect(said).toContain(`it'\\''s`)
  })

  // Stopping the service disables it. A message may only name that command if the person must run it, and
  // then it has to say so, and how to get the service back. Go reads its sources' string literals; this
  // reads the unit's sources' lines that aren't comments.
  test("messages that name stop say what it does", () => {
    const dir = join(import.meta.dir, "../../src/backup")
    const names = /local-base[^"`]* stop\b/
    let found = 0
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
      for (const line of fs.readFileSync(join(dir, file), "utf8").split("\n")) {
        // Only what the code says: comments may name the command to explain why a message doesn't.
        if (!names.test(line) || /^\s*(\*|\/\/)/.test(line)) continue
        found++
        expect([file, line.includes("disables the service") && line.includes(" start")]).toEqual([file, true])
      }
    }
    expect(found).toBeGreaterThan(0)
  })
})

// A database that stays busy is given up on at the waits a test sets, on each path that reads one, and not
// at the 60 s a step waits for itself or the 5 s of one read: within ten times the test's wait.
describe("a busy database is given up on at its wait", () => {
  const WAIT = 200
  const within = (took: number) => expect(took).toBeLessThan(Math.min(10 * WAIT, 60_000 / 4))
  const timed = async <A>(f: () => Promise<A>): Promise<[A, number]> => {
    const start = performance.now()
    const a = await f()
    return [a, performance.now() - start]
  }

  test("a backup", async () => {
    const { r } = await newRoot(tempDir())
    holdLock(r.db)
    const [err, took] = await timed(() =>
      fail(
        backup.create({
          root: r,
          output: join(tempDir(), "x" + backup.EXTENSION),
          dryRun: true,
          opts: shortBusyWaits(WAIT)
        })
      )
    )
    expect(text(err)).toContain("is busy")
    within(took)
  })

  test("a restore's stage", async () => {
    const { r } = await newRoot(tempDir())
    const res = await create(r, false)
    holdLock(r.db)
    const [err, took] = await timed(() => fail(stage(res.output, r.dir, true, [], shortBusyWaits(WAIT))))
    expect(err).toBeInstanceOf(Refused)
    expect(text(err)).toContain("is busy")
    within(took)
  })

  test("a restore's comparison", async () => {
    const { r } = await newRoot(tempDir())
    const res = await create(r, false)
    // A -shm is there, so the comparison reads the root's own file. A private copy can't turn busy.
    prepareLiveRead(r.db)
    const o = { ...shortBusyWaits(WAIT), targetRead: () => void holdLockNow(r.db) }
    const [err, took] = await timed(() => fail(stage(res.output, r.dir, true, [], o)))
    expect(err).toBeInstanceOf(Refused)
    expect(text(err)).toContain("is busy")
    within(took)
  })

  test("a restore's hold", async () => {
    const { r } = await newRoot(tempDir())
    const s = await stageOver((await create(r, false)).output, r.dir)
    s.opts = shortBusyWaits(WAIT)
    holdLock(r.db)
    const [err, took] = await timed(() => fail(s.commit()))
    expect(err).toBeInstanceOf(Refused)
    expect(text(err)).toBe(SOMEONE_ELSE_HOLDS_IT)
    within(took)
  })

  test("a copy", async () => {
    const { r } = await newRoot(tempDir())
    holdLock(r.db)
    const [err, took] = await timed(() =>
      fail(copyDatabase(r.db, join(tempDir(), "copy.db"), tempDir(), false, shortBusyWaits(WAIT)))
    )
    expect(isBusy(err)).toBe(true)
    within(took)
  })
})
