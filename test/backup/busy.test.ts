// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A busy database: never read as empty, waited out, and given up on at its wait. */
import { afterEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import * as backup from "../../src/backup/backup.ts"
import { Refused } from "../../src/backup/backup.ts"
import { isBusy, openReadOnly, closeConn } from "../../src/backup/db.ts"
import { bindingKeys, returningBindings } from "../../src/backup/issuers.ts"
import { stage } from "../../src/backup/restore.ts"
import { readComparedKeys, readComparedUsers } from "../../src/backup/restoreCompare.ts"
import { configSecrets, copyDatabase, selectedModels } from "../../src/backup/secrets.ts"
import {
  backedUpRoot,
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

const WAIT = 200

/** Runs f, which must give up at the wait a test sets and not at the step's 60 s or a read's 5 s. */
const givesUp = async <A>(f: () => Promise<A>): Promise<A> => {
  const start = performance.now()
  const a = await f()
  expect(performance.now() - start).toBeLessThan(10 * WAIT)
  return a
}

describe("a busy database", () => {
  // A read that couldn't happen must say so, and never answer as if it had read an empty database.
  test("is never read as empty", async () => {
    const { r } = await newRoot(tempDir())
    holdLock(r.db)
    const o = shortBusyWaits(0)
    const reads: Record<string, () => Promise<unknown>> = {
      "reading the settings": () => fail(configSecrets(r.db, o)),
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
    setTimeout(release, 50)
    const res = await create(r, false, shortBusyWaits(30_000))
    await wholeDatabase(await databaseIn(res.output))
    const got = res.manifest
    expect([got.schema, got.modelsToInstall, got.rowsLeftOut, got.secretNames]).toEqual([
      want.schema,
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
      const opts = shortBusyWaits(WAIT)
      const said = text(
        await givesUp(() => fail(backup.create({ root: r, output, dryRun, excludeSecrets: true, opts })))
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
    const { r, res } = await backedUpRoot()
    holdLock(r.db)
    const before = tree(r.dir, "runtime")
    const err = await givesUp(() => fail(stage(res.output, r.dir, true, [], shortBusyWaits(WAIT))))
    expect(err).toBeInstanceOf(Refused)
    expect(text(err)).toContain("is busy")
    expect(text(err)).toContain("Try again")
    expect(text(err)).toContain(`local-base --root '${r.dir}' restore --replace '${res.output}'`)
    expect(text(err)).not.toContain("database is locked")
    expect(tree(r.dir, "runtime")).toBe(before)
  })

  test("a restore waits it out", async () => {
    const { r, res } = await backedUpRoot()
    const release = holdLock(r.db)
    setTimeout(release, 50)
    const s = await ok(stage(res.output, r.dir, true, [], shortBusyWaits(30_000)))
    s.discard()
    expect(s.report.cautions.filter((c) => c.includes("can't be read"))).toEqual([])
  })

  test("a copy of a database that stays busy says where", async () => {
    const { r } = await newRoot(tempDir())
    holdLock(r.db)
    const to = join(tempDir(), "copy.db")
    const err = await givesUp(() => fail(copyDatabase(r.db, to, tempDir(), false, shortBusyWaits(WAIT))))
    expect(isBusy(err)).toBe(true)
    expect(text(err)).toStartWith("copying the database:")
    expect(fs.existsSync(to)).toBe(false)
  })

  // A path can hold a quote, and the command to run again still has to work when pasted.
  test("a root that turns busy between the report's reads stops a restore", async () => {
    const { r, res } = await backedUpRoot()
    // A -shm is there, so this reads the root's own file. A private copy can't turn busy.
    prepareLiveRead(r.db)
    const o = { ...shortBusyWaits(WAIT), targetRead: () => void holdLockNow(r.db) }
    const err = await givesUp(() => fail(stage(res.output, r.dir, true, [], o)))
    expect(err).toBeInstanceOf(Refused)
    expect(text(err)).toContain("is busy")
  })

  // The path can hold a quote, and the command to run again still has to work when pasted.
  test("the command to run again survives a quote in the path", async () => {
    const { r } = await newRoot(join(tempDir(), "it's"))
    holdLock(r.db)
    const said = text(await fail(backup.create({ root: r, dryRun: true, opts: shortBusyWaits(100) })))
    expect(said).toContain(`it'\\''s`)
  })
})
