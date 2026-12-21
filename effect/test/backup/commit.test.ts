// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a commit compares again once the person answers, and what stops it (commit_test.go). */
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Exit } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { Refused, stage, undo } from "../../src/backup/backup.ts"
import { SOMEONE_ELSE_HOLDS_IT } from "../../src/backup/commit.ts"
import { isBusy } from "../../src/backup/db.ts"
import { type Journal, journalPath, undo as undoJournal } from "../../src/backup/journal.ts"
import { BEFORE_PREFIX } from "../../src/backup/layout.ts"
import { leaveWALStatement } from "../../src/backup/options.ts"
import type { Options } from "../../src/backup/options.ts"
import { init as initRoot, open as openRoot, type Root } from "../../src/root/root.ts"
import * as Store from "../../src/store/store.ts"
import {
  cleanUpAfterAll,
  create,
  exitOf,
  fail,
  inAnotherProcess,
  inRollbackMode,
  isPutBack,
  keysNamed,
  newRoot,
  ok,
  onRootDB,
  result,
  rootAsItIs,
  shortBusyWaits as busyWaits,
  takesAWrite,
  tempDir,
  testEnv,
  text,
  tree,
  wholeDatabase
} from "./helpers.ts"

cleanUpAfterAll()

const stageOver = async (r: Root) => ok(stage((await create(r, false)).output, r.dir, true))

const shortBusyWaits = (): Options => ({ busyWait: 1, readBusyMillis: 20 })

/** holdLock takes a database for itself, as a restore does while it compares and moves. */
const holdLock = (dbPath: string) => {
  const db = new Database(dbPath)
  const mode = db.query("PRAGMA locking_mode=EXCLUSIVE").values()[0]?.[0]
  expect(mode).toBe("exclusive")
  db.run("BEGIN EXCLUSIVE")
  return () => {
    db.run("ROLLBACK")
    db.close()
  }
}

describe("a commit", () => {
  // Everything the report told the person is compared again after they answer, and each kind of change stops
  // the restore by name, with the root's files exactly as they were.
  for (const [name, statement, says] of [
    ["a key revoked", `UPDATE api_keys SET revoked_at = 'now'`, "API keys"],
    ["a key rotated", `UPDATE api_keys SET key_hash = 'another', last_rotated_at = 'now'`, "API keys"],
    ["a key narrowed", `UPDATE api_keys SET scopes = '[]'`, "API keys"],
    ["a key renamed", `UPDATE api_keys SET name = 'another'`, "API keys"],
    ["a key removed", `DELETE FROM api_keys`, "API keys"],
    [
      "a key added",
      `INSERT INTO api_keys (id, name, prefix, key_hash, scopes, created_at, last_rotated_at, expires_at, revoked_at) SELECT 'key_new', name, 'p2', 'h2', scopes, created_at, last_rotated_at, expires_at, revoked_at FROM api_keys LIMIT 1`,
      "API keys"
    ],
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
  ] as const) {
    test(`stops when what the report said has changed: ${name}`, async () => {
      const { r } = await newRoot(tempDir())
      const s = await stageOver(r)
      await onRootDB(r.db, statement)
      const before = tree(r.dir, "runtime")
      const err = await fail(s.commit())
      // Exactly the refusal, and not the same words wrapped by a failure that went through the undo.
      expect(err).toBeInstanceOf(Refused)
      expect(text(err)).toStartWith("This root changed while this waited: ")
      expect(text(err)).toContain(says)
      expect(tree(r.dir, "runtime")).toBe(before)
      expect(fs.existsSync(journalPath(r.dir))).toBe(false)
      await ok(openRoot(r.dir))
      expect(text(await fail(undo(r.dir)))).toContain("no unfinished restore")
    })
  }

  // So does what decides who can sign in, which is in files.
  test("stops when the sign-in settings changed", async () => {
    const { r } = await newRoot(tempDir())
    const s = await stageOver(r)
    const path = join(r.dir, "ui-access.json")
    fs.writeFileSync(
      path,
      fs.readFileSync(path, "utf8").replaceAll("https://accounts.example.com", "https://other.example.com")
    )
    const why = text(await fail(s.commit()))
    expect(why).toContain("changed while this waited")
    expect(why).toContain("sign-in")
  })

  // A stop can't touch what isn't its own: another process's working files stay.
  test("stopping leaves another process's working files alone", async () => {
    const { r } = await newRoot(tempDir())
    const s = await stageOver(r)
    s.opts = shortBusyWaits()
    const release = holdLock(r.db)
    try {
      // Empty, so that SQLite ignores it and this checks only whether a stop removes it.
      fs.writeFileSync(r.db + "-journal", "", { mode: 0o600 })
      await fail(s.commit())
      expect(fs.existsSync(r.db + "-journal")).toBe(true)
    } finally {
      release()
    }
  })

  test("doesn't create a database deleted while it asked", async () => {
    const { r } = await newRoot(tempDir())
    const s = await stageOver(r)
    fs.rmSync(r.db)
    const err = await fail(s.commit())
    expect(err).toBeInstanceOf(Refused)
    expect(text(err)).toContain("can't be read now")
    expect(fs.existsSync(r.db)).toBe(false)
  })

  // A root that had nothing to replace when the report was written, and has now.
  test("stops when an empty root gained settings", async () => {
    const { r: src } = await newRoot(tempDir())
    const res = await create(src, false)
    const target = await ok(initRoot(join(tempDir(), "target")))
    const s = await ok(stage(res.output, target.dir, true))
    // Opening it makes the database, as any command would.
    await onRootDB(target.db)
    expect(text(await fail(s.commit()))).toContain("changed while this waited")
  })

  // With nothing changed it goes ahead, and leaves nothing held.
  test("goes ahead when nothing changed", async () => {
    const { r } = await newRoot(tempDir())
    const s = await stageOver(r)
    await ok(s.commit())
    expect(fs.existsSync(journalPath(r.dir))).toBe(false)
    const db = new Database(r.db)
    try {
      expect(db.query("PRAGMA integrity_check").values()[0]?.[0]).toBe("ok")
      expect(Number(db.query("SELECT COUNT(*) FROM api_keys").values()[0]?.[0])).toBeGreaterThan(0)
    } finally {
      db.close()
    }
    await onRootDB(r.db, `UPDATE api_keys SET name = name`)
  })

  // Something holding the database too long stops it, plainly, with nothing changed.
  test("stops when something else holds the database", async () => {
    const { r } = await newRoot(tempDir())
    const s = await stageOver(r)
    s.opts = shortBusyWaits()
    const release = holdLock(r.db)
    try {
      const before = tree(r.dir, "runtime")
      const err = await fail(s.commit())
      expect(err).toBeInstanceOf(Refused)
      expect(text(err)).toBe(SOMEONE_ELSE_HOLDS_IT)
      expect(tree(r.dir, "runtime")).toBe(before)
    } finally {
      release()
    }
  })

  // SQLite answers with the mode it stayed in when it can't change it. A database still in write-ahead
  // logging can't be moved safely, so that stops the restore with the root as it was.
  test("stops when the database stays in WAL", async () => {
    const { r } = await newRoot(tempDir())
    const s = await stageOver(r)
    const before = tree(r.dir, "runtime")
    s.opts = { leaveWAL: "PRAGMA journal_mode" } // Answers with the mode it's in, and changes nothing.
    const r2 = await result(s.commit())
    expect(r2._tag).toBe("Failure")
    if (r2._tag === "Failure") {
      expect(r2.failure).toBeInstanceOf(Refused)
      expect(text(r2.failure)).toBe(SOMEONE_ELSE_HOLDS_IT)
    }
    expect(tree(r.dir, "runtime")).toBe(before)
    expect(Store.inWAL(r.db)).toBe(true)
  })
})

/** Counts the rows with a name in the restored database and the one moved aside: a lost write is in neither. */
const inNeither = async (dbPath: string, beforeDir: string, name: string) => {
  for (const path of [dbPath, join(beforeDir, "local-base.db")]) {
    expect([path, await keysNamed(path, name)]).toEqual([path, 0])
  }
}

describe("an undo", () => {
  // Before anything new went in, whatever a process has made since stays: an undo can't take any of it for
  // this restore's.
  for (const [name, setup] of [
    ["nothing moved", (_r: Root, _j: Journal) => {}],
    [
      "the database moved, and not the settings",
      (r: Root, j: Journal) => {
        // A later run of an undo, or a kill partway through the move aside.
        const before = join(r.dir, j.before)
        fs.mkdirSync(before, 0o700)
        fs.renameSync(r.db, join(before, "local-base.db"))
        fs.writeFileSync(r.db, "not the database", { mode: 0o600 })
      }
    ]
  ] as const) {
    test(`before anything went in leaves the rest alone: ${name}`, async () => {
      const { r } = await newRoot(tempDir())
      const s = await stageOver(r)
      try {
        // The journal lists the database and one more, which hasn't moved.
        const j: Journal = {
          version: 1,
          before: BEFORE_PREFIX + "20260101-000000",
          staging: "",
          had: ["local-base.db", "voices"],
          newRoot: false
        }
        setup(r, j)
        const made: Record<string, string> = {
          "local-base.db-wal": "someone's writes",
          "ui-access.json": "made while it waited"
        }
        for (const [n, body] of Object.entries(made)) fs.writeFileSync(join(r.dir, n), body, { mode: 0o600 })
        await ok(undoJournal(r.dir, j, () => {}, {}))
        for (const [n, body] of Object.entries(made)) {
          expect([n, fs.readFileSync(join(r.dir, n), "utf8")]).toEqual([n, body])
        }
        expect(fs.existsSync(join(r.dir, j.before))).toBe(false)
        await wholeDatabase(r.db)
      } finally {
        s.discard()
      }
    })
  }

  // An undo that's stopped partway leaves a root the next one can finish, whichever step it was, and that
  // root is the one the restore started from, byte for byte.
  test("stopped partway can be run again", async () => {
    const steps: Array<string> = []
    {
      const { r } = await newRoot(tempDir())
      const s = await stageOver(r)
      s.opts = {
        step: (step) => {
          if (step.startsWith("undo ")) steps.push(step)
          return step === "finish" ? new Error("injected") : undefined
        }
      }
      await fail(s.commit())
    }
    // Then only the release, which has to stay after everything is back.
    expect(steps.slice(-2)).toEqual(["undo back local-base.db", "undo released"])
    for (const step of steps) {
      const { r } = await newRoot(tempDir())
      const s = await stageOver(r)
      const before = rootAsItIs(r.dir, "runtime")
      // Commit fails after it has moved everything, and its undo crashes at this step.
      s.opts = {
        step: (at) => {
          if (at === "finish") return new Error("injected")
          if (at === step) throw new Error("crash")
          return undefined
        }
      }
      const exit = await exitOf(s.commit())
      expect([step, Exit.hasDies(exit)]).toEqual([step, true])
      await fail(openRoot(r.dir))
      await ok(undo(r.dir))
      isPutBack(before, r.dir, "runtime")
      await ok(openRoot(r.dir))
      await takesAWrite(r.db)
    }
  }, 120_000)

  // A new root has no database in its journal. Killed once the restored files are in, an undo has to remove
  // all of them, including what the restored database made beside itself.
  test("on a new root leaves nothing", async () => {
    const { r: src } = await newRoot(tempDir())
    const res = await create(src, false)
    const target = join(tempDir(), "target")
    const s = await ok(stage(res.output, target, false))
    s.opts = {
      step: (step) => {
        if (step !== "finish") return undefined
        for (const suffix of ["-wal", "-shm", "-journal"]) {
          fs.writeFileSync(join(target, "local-base.db" + suffix), "the restored database's", { mode: 0o600 })
        }
        throw new Error("crash")
      }
    }
    expect(Exit.hasDies(await exitOf(s.commit()))).toBe(true)
    await ok(undo(target))
    expect(fs.existsSync(target) ? fs.readdirSync(target) : []).toEqual([])
    expect(fs.existsSync(target)).toBe(false)
  })

  // Go ignores what removing the staging directory says. A staging directory that won't go must not stop the
  // undo before it removes the journal, or every later undo would stop there too and the root stay refused.
  test("finishes when the staging directory can't be removed", async () => {
    const { r } = await newRoot(tempDir())
    const s = await stageOver(r)
    const stuck = join(s.dir, "stuck")
    s.opts = {
      step: (step) => {
        if (step !== "finish") return undefined
        fs.mkdirSync(stuck, 0o700)
        fs.writeFileSync(join(stuck, "file"), "")
        fs.chmodSync(stuck, 0o500)
        throw new Error("crash")
      }
    }
    try {
      expect(Exit.hasDies(await exitOf(s.commit()))).toBe(true)
      expect(fs.existsSync(stuck)).toBe(true)
      await ok(undo(r.dir))
      expect(fs.existsSync(journalPath(r.dir))).toBe(false)
      await ok(openRoot(r.dir))
    } finally {
      if (fs.existsSync(stuck)) fs.chmodSync(stuck, 0o700)
    }
  })
})

describe("a commit, more", () => {
  // Something the report couldn't read doesn't turn the rest of the comparison off: the keys were read, so a
  // key revoked while it asked is still seen.
  test("a partly unreadable root is still compared", async () => {
    const { r } = await newRoot(tempDir())
    const res = await create(r, false)
    await onRootDB(r.db, `ALTER TABLE auth_role_permissions RENAME COLUMN permission TO granted`)
    const s = await ok(stage(res.output, r.dir, true))
    expect(s.live).toBeDefined()
    await onRootDB(r.db, `UPDATE api_keys SET revoked_at = 'now'`)
    const why = text(await fail(s.commit()))
    expect(why).toContain("changed while this waited")
    expect(why).toContain("API keys")
  })

  // The control: what couldn't be read is compared as a fact, between a read-only read for the report and a
  // read-write one here. If those ever described it differently, a broken root could never be restored.
  test("a partly unreadable root that didn't change is restored", async () => {
    const { r } = await newRoot(tempDir())
    const res = await create(r, false)
    await onRootDB(r.db, `ALTER TABLE auth_role_permissions RENAME COLUMN permission TO granted`)
    const s = await ok(stage(res.output, r.dir, true))
    expect(s.live).toBeDefined()
    expect(s.live?.signIn.unreadable).not.toBe(";;;")
    await ok(s.commit())
    await wholeDatabase(r.db)
    expect(fs.existsSync(journalPath(r.dir))).toBe(false)
  })

  // The journal is written twice, and an undo depends on what it says, so the second one has to reach the
  // disk before anything moves, as the first does.
  test("the second journal reaches the disk before anything moves", async () => {
    const { r } = await newRoot(tempDir())
    const s = await stageOver(r)
    const movedBy: Array<boolean> = []
    s.opts = {
      dirSync: (_dir, fd) => {
        movedBy.push(fs.readdirSync(r.dir).some((n) => n.startsWith(BEFORE_PREFIX)))
        fs.fsyncSync(fd)
      }
    }
    await ok(s.commit())
    expect(movedBy.length).toBeGreaterThanOrEqual(2)
    expect(movedBy.slice(0, 2)).toEqual([false, false])
  })

  // A root from before write-ahead logging: its connection takes no lock until it's used, so one can be open
  // here. A write it starts during the move waits, then fails, and is in neither database.
  test("a write during the move fails and is not lost", async () => {
    const { r } = await newRoot(tempDir())
    inRollbackMode(r.db)
    const s = await stageOver(r)
    const d = tempDir()
    const go = join(d, "go")
    const trying = join(d, "trying")
    const late = Bun.spawn([process.execPath, join(import.meta.dir, "process.ts"), "late-writer", r.db, go, trying], {
      env: { ...process.env },
      stdout: "pipe",
      stderr: "pipe"
    })
    const out = late.stdout.getReader()
    let said = ""
    while (!said.includes("ready\n")) {
      const { value, done } = await out.read()
      if (done) throw new Error(`the writer ended: ${said}`)
      said += new TextDecoder().decode(value)
    }
    let started = false
    s.opts = {
      step: (step) => {
        if (step === "before" && !started) {
          started = true
          fs.writeFileSync(go, "")
          // Until it is trying to write, so that its write meets the restore and not what comes after.
          for (let i = 0; i < 5000 && !fs.existsSync(trying); i++) Bun.sleepSync(1)
          Bun.sleepSync(50)
        }
        return undefined
      }
    }
    const done = await ok(s.commit())
    for (;;) {
      const { value, done: ended } = await out.read()
      if (ended) break
      said += new TextDecoder().decode(value)
    }
    await late.exited
    expect(said).toContain("wrote: ")
    expect(said).not.toContain("wrote: <nil>")
    await inNeither(r.db, done.beforeDir, "written during the move")
  })

  // A command started once the journal is there is refused, and what it says tells someone a restore is
  // running, and not to undo it. The other process does what every command does first.
  test("a command started during a restore is refused", async () => {
    const { r } = await newRoot(tempDir())
    const s = await stageOver(r)
    let said = ""
    s.opts = {
      step: (step) => {
        if (step === "before") said = inAnotherProcess("open-root", r.dir).out
        return undefined
      }
    }
    await ok(s.commit())
    expect(said).toStartWith("REFUSED")
    expect(said).toContain("A restore is running on")
    expect(said).toContain("Wait for it to finish")
  })

  // On the default root that refusal says so, as other messages about a running gateway do.
  test("a command refused during a restore on the default root says so", async () => {
    const { r: src } = await newRoot(tempDir())
    const res = await create(src, false)
    const home = tempDir()
    const was = { ...testEnv }
    testEnv["HOME"] = home
    testEnv["LOCALBASE_ROOT"] = ""
    try {
      const target = join(home, ".local", "share", "local-base")
      const s = await ok(stage(res.output, target, false))
      let said = ""
      s.opts = {
        step: (step) => {
          if (step === "before") said = inAnotherProcess("open-root", target).out
          return undefined
        }
      }
      await ok(s.commit())
      expect(said).toContain(
        `A restore is running on '${target}'. This is the default root, the one your installed LocalBase uses. Wait for it to finish, then run this again.`
      )
    } finally {
      for (const k of Object.keys(testEnv)) delete testEnv[k]
      Object.assign(testEnv, was)
    }
  })

  // Killed between writing the journal and comparing: every command refuses until --undo, as for any other
  // point of a restore, and --undo leaves the root as it was.
  for (const step of ["hold", "compared", "before"]) {
    test(`a killed restore is put back: ${step}`, async () => {
      const { r } = await newRoot(tempDir())
      const res = await create(r, false)
      const before = rootAsItIs(r.dir, "runtime")
      const killed = inAnotherProcess("kill-commit", res.output, r.dir, step)
      expect([killed.signal, killed.out.includes("NOT KILLED")]).toEqual(["SIGKILL", false])
      expect(fs.existsSync(journalPath(r.dir))).toBe(true)
      expect(text(await fail(openRoot(r.dir)))).toContain("restore --undo")
      await ok(undo(r.dir))
      isPutBack(before, r.dir, "runtime")
      // Only the switch may change the header, and it comes after these two.
      if (step !== "before") expect(new Uint8Array(fs.readFileSync(r.db))).toEqual(before.database)
      await wholeDatabase(r.db)
      await takesAWrite(r.db)
    })
  }

  // A connection in this process stops a restore, and what it writes is kept. SQLite shares its locks within
  // a process, so this can't show what another process does: that's otherProcess.test.ts.
  test("a connection in this process stops a restore", async () => {
    const { r } = await newRoot(tempDir())
    const s = await stageOver(r)
    s.opts = busyWaits(100)
    const st = await ok(Store.open(r.db))
    try {
      await ok(st.sql.unsafe("SELECT COUNT(*) FROM api_keys").values)
      const err = await fail(s.commit())
      expect(err).toBeInstanceOf(Refused)
      expect(text(err)).toBe(SOMEONE_ELSE_HOLDS_IT)
      expect(fs.existsSync(journalPath(r.dir))).toBe(false)
      await ok(st.sql.unsafe(`UPDATE api_keys SET name = 'written after it stopped'`).raw)
      const n = await ok(st.sql.unsafe(`SELECT COUNT(*) FROM api_keys WHERE name = 'written after it stopped'`).values)
      expect(Number(n[0]?.[0])).toBeGreaterThan(0)
    } finally {
      await ok(st.close)
    }
  })

  // Once a restore holds a database in write-ahead logging, a process arriving late can't write to it, so its
  // write is neither lost in the moved database nor found in the restored one.
  test("a write while a restore holds the database fails", async () => {
    const { r } = await newRoot(tempDir())
    const s = await stageOver(r)
    let attempt: unknown = undefined
    let tried = false
    s.opts = {
      step: (step) => {
        if (step !== "before") return undefined
        tried = true
        const late = new Database(r.db)
        try {
          late.run("PRAGMA busy_timeout = 50")
          late.run(`UPDATE api_keys SET name = 'written during the move'`)
          attempt = "succeeded"
        } catch (e) {
          attempt = e
        } finally {
          late.close()
        }
        return undefined
      }
    }
    const done = await ok(s.commit())
    expect(tried).toBe(true)
    expect(attempt).not.toBe("succeeded")
    await inNeither(r.db, done.beforeDir, "written during the move")
  })

  test("a restore leaves WAL with journal_mode=DELETE", () => {
    expect(leaveWALStatement({})).toBe("PRAGMA journal_mode=DELETE")
    expect(leaveWALStatement({ leaveWAL: "PRAGMA x" })).toBe("PRAGMA x")
  })

  // The lock taken for the comparison is kept until the move, so nothing writes in between and what was
  // compared is what moves. A write tried there fails as busy and is in neither database.
  test("nothing writes between the comparison and the move", async () => {
    const written = "written between the comparison and the move"
    const { r } = await newRoot(tempDir())
    const s = await stageOver(r)
    let attempt: unknown = undefined
    let reached = false
    s.opts = {
      step: (step) => {
        if (step !== "switched") return undefined
        reached = true
        const late = new Database(r.db)
        try {
          late.run("PRAGMA busy_timeout = 0")
          late.run(`UPDATE api_keys SET name = ?`, [written])
          attempt = "succeeded"
        } catch (e) {
          attempt = e
        } finally {
          late.close()
        }
        return undefined
      }
    }
    const done = await ok(s.commit())
    expect(reached).toBe(true)
    // Refused because it was locked out: any other failure wouldn't show anything about the lock.
    expect(isBusy(attempt)).toBe(true)
    await inNeither(r.db, done.beforeDir, written)
  })
})
