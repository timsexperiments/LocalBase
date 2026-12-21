// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a restore meets from another process (wal_other_process_test.go), and a backup beside a writer
 * (backup_test.go's TestBackupWhileWriting). A connection in this process can't show it: SQLite shares its
 * locks within a process, and POSIX ones belong to the process. These use a real second process, opened the
 * way every command opens a database: test/backup/process.ts.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { Refused, stage } from "../../src/backup/backup.ts"
import { SOMEONE_ELSE_HOLDS_IT } from "../../src/backup/commit.ts"
import { journalPath } from "../../src/backup/journal.ts"
import * as Store from "../../src/store/store.ts"
import {
  cleanUpAfterAll,
  create,
  fail,
  idleStore,
  keysNamed,
  killIdle,
  newRoot,
  ok,
  restore,
  shortBusyWaits,
  tempDir,
  text,
  triesForTheLock,
  withStore
} from "./helpers.ts"

cleanUpAfterAll()
afterEach(killIdle)

const stageOver = async (dir: string, file: string) => ok(stage(file, dir, true))

const rowsWritten = (dbPath: string, value: string) =>
  withStore(dbPath, (st) =>
    Effect.gen(function* () {
      const integrity = yield* st.sql.unsafe("PRAGMA integrity_check").values
      expect(integrity[0]?.[0]).toBe("ok")
      const n = yield* st.sql.unsafe("SELECT COUNT(*) FROM written WHERE value = ?", [value]).values
      return Number(n[0]?.[0])
    })
  )

describe("another process", () => {
  // A process with the database open stops a restore, however idle it is, and what it writes afterwards is kept.
  test("idle with the database open stops a restore", async () => {
    const written = "written after it stopped"
    const { r } = await newRoot(tempDir())
    const s = await stageOver(r.dir, (await create(r, false)).output)
    s.opts = shortBusyWaits(200)
    const other = idleStore(r.db)
    const err = await fail(s.commit())
    expect(err).toBeInstanceOf(Refused)
    expect(text(err)).toBe(SOMEONE_ELSE_HOLDS_IT)
    expect(fs.existsSync(journalPath(r.dir))).toBe(false)
    expect(other.write("key", written)).toBe("wrote: <nil>")
    await other.stop()
    expect(await keysNamed(r.db, written)).toBeGreaterThan(0)
  })

  // Whatever a restore does about a process attached to the database, that process's write can't report
  // success and then be gone. It's read back with that process gone, since its own close could write it.
  test("a write from another process is never reported and lost", async () => {
    const written = "written during the move"
    const { r } = await newRoot(tempDir())
    const s = await stageOver(r.dir, (await create(r, false)).output)
    const other = idleStore(r.db)
    let said = ""
    s.opts = {
      ...shortBusyWaits(200),
      step: (step) => {
        if (step === "before") said = other.write("key", written)
        return undefined
      }
    }
    const done = await Effect.runPromise(Effect.result(s.commit()))
    if (done._tag === "Failure") {
      expect(text(done.failure)).toBe(SOMEONE_ELSE_HOLDS_IT)
      expect(other.write("key", written)).toBe("wrote: <nil>")
      await other.stop()
      expect(await keysNamed(r.db, written)).toBeGreaterThan(0)
      return
    }
    await other.stop()
    expect(await keysNamed(r.db, written)).toBe(0)
    const moved = await keysNamed(join(done.success.beforeDir, "local-base.db"), written)
    if (said === "wrote: <nil>") expect(moved).toBeGreaterThan(0)
  })

  // A stop's close must not count as the last connection beside a process that's attached: that would delete
  // the process's -wal while saying nothing was changed. What it wrote stays however it ends.
  for (const ends of ["closes", "is killed", "closes after a third process writes"]) {
    test(`a stop beside an attached process leaves its writes: it ${ends}`, async () => {
      const { r } = await newRoot(tempDir())
      const s = await stageOver(r.dir, (await create(r, false)).output)
      s.opts = shortBusyWaits(200)
      const other = idleStore(r.db)
      expect(other.write("key", "changed by the other process")).toBe("wrote: <nil>")
      expect(fs.statSync(r.db + "-wal").size).toBeGreaterThan(0)
      const err = await fail(s.commit())
      expect(err).toBeInstanceOf(Refused)
      expect(text(err)).toBe(SOMEONE_ELSE_HOLDS_IT)
      expect(fs.existsSync(r.db + "-wal") && fs.statSync(r.db + "-wal").size > 0).toBe(true)
      expect(other.write("row", "first")).toBe("wrote: <nil>")
      const third = ends === "closes after a third process writes"
      if (third) {
        const another = idleStore(r.db)
        expect(another.write("row", "second")).toBe("wrote: <nil>")
        await other.stop()
        await another.stop()
      } else if (ends === "is killed") {
        await other.kill()
      } else {
        await other.stop()
      }
      expect(await rowsWritten(r.db, "first")).toBe(1)
      if (third) expect(await rowsWritten(r.db, "second")).toBe(1)
    })
  }

  // Closing any descriptor on a file drops this process's locks on it, so a raw read of the database while a
  // restore holds it mustn't cost the restore its lock.
  test("a raw read during the hold keeps the lock", async () => {
    const { r } = await newRoot(tempDir())
    const s = await stageOver(r.dir, (await create(r, false)).output)
    let got = ""
    let reached = false
    s.opts = {
      step: (step) => {
        if (step === "before") {
          reached = true
          Store.inWAL(r.db)
          got = triesForTheLock(r.db)
        }
        return undefined
      }
    }
    await ok(s.commit())
    expect(reached).toBe(true)
    expect(got.includes("locked") || got.includes("busy")).toBe(true)
  })
})

// A backup beside a writer: a read that lost to the writer must not look like an empty database.
test("a backup while another process writes", async () => {
  const { r } = await newRoot(tempDir())
  const want = (await create(r, false)).manifest
  const writer = Bun.spawn([process.execPath, join(import.meta.dir, "process.ts"), "busy-writer", r.db], {
    env: { ...process.env },
    stdout: "pipe",
    stderr: "inherit"
  })
  try {
    const out = writer.stdout.getReader()
    let said = ""
    while (!said.includes("writing")) {
      const { value, done } = await out.read()
      if (done) throw new Error(`the writer ended: ${said}`)
      said += new TextDecoder().decode(value)
    }
    out.releaseLock()
    for (let i = 0; i < 3; i++) {
      const res = await create(r, false)
      const got = res.manifest
      expect([got.migrations, got.modelsToInstall, got.rowsLeftOut, got.secretNames]).toEqual([
        want.migrations,
        want.modelsToInstall,
        want.rowsLeftOut,
        want.secretNames
      ])
      await restore(res.output, join(tempDir(), "new"), false)
    }
  } finally {
    writer.kill("SIGKILL")
    await writer.exited
  }
}, 60_000)
