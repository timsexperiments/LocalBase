// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A restore's commit, its failures and crashes, and its undo (backup_test.go). */
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { stage, type Staged, undo } from "../../src/backup/backup.ts"
import { journalPath } from "../../src/backup/journal.ts"
import { BEFORE_PREFIX } from "../../src/backup/layout.ts"
import type { Options } from "../../src/backup/options.ts"
import { CHANGED_KEY_LINE, HELD_KEY_LINE, REVOKED_LINE, SIGN_OUT_LINE } from "../../src/backup/layout.ts"
import { ROWS_LEFT_OUT, ownedByMe } from "../../src/backup/secrets.ts"
import { checkRootFiles } from "../../src/obs/rootfiles.ts"
import { RESTORE_JOURNAL_NAME } from "../../src/root/files.ts"
import { lock } from "../../src/root/lock.ts"
import { open as openRoot } from "../../src/root/root.ts"
import * as voices from "../../src/voices/voices.ts"
import {
  cleanUpAfterAll,
  create,
  editDB,
  fail,
  isPutBack,
  leftovers,
  newRoot,
  ok,
  pack,
  read,
  restore,
  result,
  rootAsItIs,
  exitOf,
  SECRET_HF,
  tempDir,
  testEnv,
  text,
  tree,
  VOICE_ID,
  withStore,
  write
} from "./helpers.ts"

cleanUpAfterAll()

const stageOf = (file: string, target: string, replace: boolean) => ok(stage(file, target, replace))

/** Runs a commit, with the test's environment, and gives back its failure's text, or "" for success. */
const commitError = async (s: Staged): Promise<string> => {
  const r = await result(s.commit())
  return r._tag === "Failure" ? text(r.failure) : ""
}

describe("a restore", () => {
  test("deletes the rows it leaves out", async () => {
    const { r } = await newRoot(tempDir())
    const e = await read((await create(r, false)).output)
    editDB(
      e,
      `INSERT INTO local_sessions (id, token_hash, created_at, last_seen_at, idle_expires_at, absolute_expires_at) VALUES ('crafted', 'crafted', 1, 9999999999, 9999999999, 9999999999)`,
      `INSERT INTO local_login_links (token_hash, created_at, expires_at) VALUES ('crafted', 1, 9999999999)`,
      `INSERT OR REPLACE INTO go_settings (key, value, updated_at) VALUES ('access.first-run-link-shown', '1', 'x')`,
      `INSERT INTO model_observed_memory (model_id, artifact_sha256, launch_shape, peak_bytes, method, observed_at) VALUES ('m', 'crafted', 's', 1, 'm', 'x')`
    )
    const crafted = join(tempDir(), "crafted.lbbackup")
    pack(crafted, e)
    const target = join(tempDir(), "target")
    await restore(crafted, target, false)
    const db = new Database(join(target, "local-base.db"))
    try {
      for (const table of ROWS_LEFT_OUT) {
        expect([table, db.query(`SELECT COUNT(*) FROM ${table}`).values()[0]?.[0]]).toEqual([table, 0])
      }
      expect(
        db.query(`SELECT COUNT(*) FROM go_settings WHERE key = 'access.first-run-link-shown'`).values()[0]?.[0]
      ).toBe(0)
    } finally {
      db.close()
    }
  })

  test("keeps revocations", async () => {
    const { r } = await newRoot(tempDir())
    const { leaked, removed } = await withStore(r.db, (st) =>
      Effect.gen(function* () {
        for (const stmt of [
          `INSERT INTO auth_users (id, status, created_at, updated_at) VALUES ('user-removed', 'active', 'x', 'x')`,
          `INSERT INTO auth_users (id, status, created_at, updated_at) VALUES ('user-disabled', 'active', 'x', 'x')`,
          `INSERT INTO auth_users (id, status, created_at, updated_at) VALUES ('user-by-mail', 'active', 'x', 'x')`,
          `INSERT INTO auth_user_emails (user_id, email) VALUES ('user-by-mail', 'moved@example.com')`,
          `INSERT INTO auth_users (id, status, created_at, updated_at) VALUES ('user-pending', 'pending', 'x', 'x')`,
          `INSERT INTO auth_users (id, status, created_at, updated_at) VALUES ('user-active-now', 'pending', 'x', 'x')`
        ]) {
          yield* st.sql.unsafe(stmt)
        }
        const leaked = (yield* st.createAPIKey("leaked", ["inference:chat"])).key
        const removed = (yield* st.createAPIKey("removed since", ["inference:chat"])).key
        return { leaked, removed }
      })
    )
    const res = await create(r, false)

    // After the backup: one key leaks and is revoked, one is deleted, one is made, a user goes.
    await withStore(r.db, (st) =>
      Effect.gen(function* () {
        yield* st.revokeAPIKey(leaked.id)
        yield* st.deleteAPIKey(removed.id)
        yield* st.createAPIKey("made since", ["inference:chat"])
        for (const stmt of [
          `DELETE FROM auth_users WHERE id = 'user-1'`,
          `UPDATE auth_users SET status = 'removed' WHERE id = 'user-removed'`,
          `UPDATE auth_users SET status = 'disabled' WHERE id = 'user-disabled'`,
          // The same address under another id: a withdrawn invitation made again and withdrawn.
          `DELETE FROM auth_user_emails WHERE user_id = 'user-by-mail'`,
          `DELETE FROM auth_users WHERE id = 'user-by-mail'`,
          `INSERT INTO auth_users (id, status, created_at, updated_at) VALUES ('another-id', 'removed', 'x', 'x')`,
          `INSERT INTO auth_user_emails (user_id, email) VALUES ('another-id', 'moved@example.com')`,
          `UPDATE auth_users SET status = 'active' WHERE id = 'user-active-now'`
        ]) {
          yield* st.sql.unsafe(stmt)
        }
      })
    )

    const { report } = await restore(res.output, r.dir, true)
    expect(report.revocationsKept).toBe(1)
    expect(report.keysLeftOut.map((k) => k.name)).toEqual(["removed since"])
    expect(report.keysLost.map((k) => k.name)).toEqual(["made since"])
    expect(report.returningUsers).toBe(1)
    expect(report.userStatusesKept).toBe(3)
    expect(report.usersGoingBackToAnOlderStatus).toBe(1)
    expect(report.rules).toEqual([SIGN_OUT_LINE, HELD_KEY_LINE, REVOKED_LINE, CHANGED_KEY_LINE])

    await withStore(r.db, (st) =>
      Effect.gen(function* () {
        const k = yield* st.apiKeyById(leaked.id)
        expect(k.revokedAt).toBeDefined()
        for (const [id, want] of Object.entries({
          "user-removed": "removed",
          "user-disabled": "disabled",
          "user-by-mail": "removed",
          "user-pending": "pending",
          "user-1": "active",
          "user-active-now": "pending"
        })) {
          const rows = yield* st.sql.unsafe(`SELECT status FROM auth_users WHERE id = ?`, [id]).values
          expect([id, rows[0]?.[0]]).toEqual([id, want])
        }
      })
    )
  })

  // A long-lived root can hold many revoked keys, so a bare count reads as that many that work.
  test("counts keys by state", async () => {
    const { r, secret: active } = await newRoot(tempDir())
    const others = await withStore(r.db, (st) =>
      Effect.gen(function* () {
        const out: Array<string> = []
        for (let i = 0; i < 2; i++) {
          const { key, raw } = yield* st.createAPIKey(`revoked-${i}`, ["inference:chat"])
          yield* st.revokeAPIKey(key.id)
          out.push(raw)
        }
        const { key, raw } = yield* st.createAPIKey("expired", ["inference:chat"])
        yield* st.sql.unsafe(`UPDATE api_keys SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`, [key.id])
        out.push(raw)
        return out
      })
    )
    const target = join(tempDir(), "target")
    const { report } = await restore((await create(r, false)).output, target, false)
    expect(report.keys).toEqual({ total: 4, active: 1, revoked: 2, expired: 1 })
    expect(report.rules.join(" ")).toContain("revoked ones stay revoked")
    await withStore(join(target, "local-base.db"), (st) =>
      Effect.gen(function* () {
        const k = yield* st.resolveAPIKey(active)
        expect(k?.revokedAt).toBeUndefined()
        for (const secret of others) {
          const k = yield* Effect.orElseSucceed(st.resolveAPIKey(secret), () => undefined)
          expect(k === undefined || k === null || k.revokedAt !== undefined || k.name === "expired").toBe(true)
        }
      })
    )
  })

  for (const mask of [0, 0o077]) {
    test(`into a new root, umask ${mask.toString(8)}`, async () => {
      const { r, secret } = await newRoot(tempDir())
      const res = await create(r, false)
      const parent = tempDir()
      const was = process.umask(mask)
      const target = join(parent, "deep", "new")
      try {
        await restore(res.output, target, false)
      } finally {
        process.umask(was)
      }
      expect(leftovers(parent)).toEqual([])
      const opened = await ok(openRoot(target))
      expect((await ok(checkRootFiles(opened.dir))).length).toBe(0)
      const walk = (p: string) => {
        const info = fs.lstatSync(p)
        expect([p, info.mode & 0o777]).toEqual([p, info.isDirectory() ? 0o700 : 0o600])
        expect(ownedByMe(info)).toBe(true)
        if (info.isDirectory()) for (const n of fs.readdirSync(p)) walk(join(p, n))
      }
      walk(target)
      await withStore(opened.db, (st) =>
        Effect.gen(function* () {
          const cfg = yield* st.loadConfig()
          expect(cfg.root).toBe(opened.dir)
          expect(cfg.hfToken).toBe(SECRET_HF)
          expect(yield* st.resolveAPIKey(secret)).toBeDefined()
        })
      )
      expect(fs.existsSync(voices.path(opened.dir, VOICE_ID) ?? "")).toBe(true)
      for (const n of fs.readdirSync(target)) {
        expect(["models", "runs", "service"].includes(n) || n.startsWith(".before-restore")).toBe(false)
      }
    })
  }

  test("replace", async () => {
    const parent = tempDir()
    const { r } = await newRoot(parent)
    const res = await create(r, false)
    const model = join(r.dir, "models", "llm", "a.gguf")
    const inode = fs.statSync(model).ino
    // Changes after the backup, which replacing must undo, and keep aside.
    write(join(r.dir, "catalog.d", "later.json"), "{}")
    expect(text(await fail(stage(res.output, r.dir, false)))).toContain("--replace")
    const { done } = await restore(res.output, r.dir, true)
    expect(fs.statSync(model).ino).toBe(inode)
    for (const kept of ["logs/events.jsonl", "runs/run_1.json", "runtime/ui-csrf.key", "service/manifest.json"]) {
      expect([kept, fs.existsSync(join(r.dir, kept))]).toEqual([kept, true])
    }
    expect(fs.existsSync(join(r.dir, "catalog.d", "later.json"))).toBe(false)
    expect(done.beforeDir.split("/").pop()?.startsWith(BEFORE_PREFIX)).toBe(true)
    expect(fs.statSync(done.beforeDir).mode & 0o777).toBe(0o700)
    expect(fs.existsSync(join(done.beforeDir, "catalog.d", "later.json"))).toBe(true)
    await ok(openRoot(r.dir))
    expect(leftovers(parent)).toEqual([])
  })

  describe("refuses targets", () => {
    test("a running gateway", async () => {
      const { r } = await newRoot(tempDir())
      const res = await create(r, false)
      const unlock = await ok(lock(r, "127.0.0.1", 1))
      try {
        expect(text(await fail(stage(res.output, r.dir, true)))).toContain("Stop it where it is running")
      } finally {
        await ok(unlock)
      }
    })
    test("a directory that isn't a root, a file, another user's, / and home", async () => {
      const { r } = await newRoot(tempDir())
      const res = await create(r, false)
      const d = tempDir()
      write(join(d, "photos", "a.jpg"), "mine")
      const before = tree(d)
      for (const replace of [false, true]) {
        expect(text(await fail(stage(res.output, join(d, "photos"), replace)))).toContain("not this LocalBase root")
      }
      expect(tree(d)).toBe(before)
      write(join(d, "f"), "x")
      expect(text(await fail(stage(res.output, join(d, "f"), false)))).toContain("not a directory")
      if (process.getuid?.() !== 0) await fail(stage(res.output, "/usr", false))
      for (const target of ["/", testEnv.HOME ?? "/"]) await fail(stage(res.output, target, true))
    })
    test("an unfinished restore", async () => {
      const { r } = await newRoot(tempDir())
      const res = await create(r, false)
      const { r: r2 } = await newRoot(tempDir())
      write(join(r2.dir, RESTORE_JOURNAL_NAME), "{}")
      expect(text(await fail(stage(res.output, r2.dir, true)))).toContain("restore --undo")
    })
  })

  test("a dry run writes nothing", async () => {
    const { r } = await newRoot(tempDir())
    const res = await create(r, false)
    const parent = tempDir()
    let before = tree(parent)
    ;(await stageOf(res.output, join(parent, "target"), false)).discard()
    expect(tree(parent)).toBe(before)
    // On a root with data too.
    before = tree(r.dir)
    ;(await stageOf(res.output, r.dir, true)).discard()
    expect(tree(r.dir)).toBe(before)
  })
})

/** Every place a restore can stop, as it runs. */
const steps = async (file: string, target: string, replace: boolean): Promise<Array<string>> => {
  const out: Array<string> = []
  const s = await stageOf(file, target, replace)
  s.opts = {
    step: (name) => {
      out.push(name)
      return undefined
    }
  }
  await ok(s.commit())
  return out
}

/** failSyncs replaces s's directory sync. A restore that finishes syncs after the journal, the moves, and its removal. */
const failSyncs = (s: Staged, f: (call: number) => Error | undefined) => {
  let call = 0
  const o: Options = {
    dirSync: () => {
      call++
      const e = f(call)
      if (e !== undefined) throw e
    }
  }
  s.opts = o
}

const errno = (code: string) => Object.assign(new Error(code), { code })

describe("a restore that fails", () => {
  test("goes back after a failure or a crash at every step", async () => {
    const { r } = await newRoot(join(tempDir(), "probe"))
    const all = await steps((await create(r, false)).output, r.dir, true)
    expect(all.length).toBeGreaterThanOrEqual(8)
    for (const name of all) {
      for (const crash of [false, true]) {
        const parent = tempDir()
        const { r } = await newRoot(parent)
        const b = await create(r, false)
        const before = rootAsItIs(r.dir, "runtime", ".before-restore")
        const s = await stageOf(b.output, r.dir, true)
        s.opts = {
          step: (at) => {
            if (at !== name) return undefined
            if (crash) throw new Error("crash")
            return new Error(`injected at ${at}`)
          }
        }
        if (crash) {
          const exit = await exitOf(s.commit())
          expect([name, Exit.isFailure(exit) && Exit.hasDies(exit)]).toEqual([name, true])
          const why = text(await fail(openRoot(r.dir)))
          expect(why).toContain("a restore did not finish")
          expect(why).toContain("restore --undo")
          await ok(undo(r.dir))
        } else {
          expect([name, await commitError(s)]).toEqual([name, expect.stringContaining("put back")])
        }
        await ok(openRoot(r.dir))
        isPutBack(before, r.dir, "runtime")
        expect(leftovers(parent)).toEqual([])
      }
    }
  }, 120_000)

  for (const failing of [1, 2, 3]) {
    test(`that can't reach the disk goes back: sync ${failing}`, async () => {
      const parent = tempDir()
      const { r } = await newRoot(parent)
      const res = await create(r, false)
      const before = rootAsItIs(r.dir, "runtime", ".before-restore")
      const s = await stageOf(res.output, r.dir, true)
      failSyncs(s, (call) => (call === failing ? errno("EIO") : undefined))
      expect(await commitError(s)).toContain("put back")
      await ok(openRoot(r.dir))
      isPutBack(before, r.dir, "runtime")
      expect(leftovers(parent)).toEqual([])
    })
  }

  // Going back can hit the same disk. The journal has to survive that, or nothing can finish the job.
  test("an undo that can't reach the disk can run again", async () => {
    const { r } = await newRoot(tempDir())
    const res = await create(r, false)
    const before = rootAsItIs(r.dir, "runtime", ".before-restore")
    const s = await stageOf(res.output, r.dir, true)
    let failing = true
    // From the sync after the files moved in, so that there's something to put back.
    failSyncs(s, (call) => (failing && call >= 3 ? errno("EIO") : undefined))
    expect(await commitError(s)).toContain("so did putting things back")
    expect(text(await fail(openRoot(r.dir)))).toContain("a restore did not finish")
    failing = false
    await ok(undo(r.dir))
    await ok(openRoot(r.dir))
    isPutBack(before, r.dir, "runtime")
  })

  test("works where directories can't sync", async () => {
    for (const unsupported of ["EINVAL", "ENOTSUP"]) {
      const { r } = await newRoot(tempDir())
      const s = await stageOf((await create(r, false)).output, r.dir, true)
      failSyncs(s, () => errno(unsupported))
      expect([unsupported, await commitError(s)]).toEqual([unsupported, ""])
    }
  })

  // After the journal is gone the restore has happened, so a failed sync must not report otherwise.
  test("that finished stays finished", async () => {
    const { r } = await newRoot(tempDir())
    const s = await stageOf((await create(r, false)).output, r.dir, true)
    let failed = false
    failSyncs(s, () => {
      if (fs.existsSync(journalPath(r.dir))) return undefined
      failed = true
      return errno("EIO")
    })
    expect(await commitError(s)).toBe("")
    expect(failed).toBe(true)
    await ok(openRoot(r.dir))
  })

  // A restored root gets the checks a gateway gets before the restore counts as finished.
  test("is verified before it finishes", async () => {
    const { r } = await newRoot(tempDir())
    const res = await create(r, false)
    const before = rootAsItIs(r.dir, "runtime")
    const s = await stageOf(res.output, r.dir, true)
    s.opts = {
      step: (at) => {
        // What is already moved in stops being trustworthy, just before the check.
        if (at === "in local-base.db") fs.chmodSync(join(r.dir, "ui-access.json"), 0o666)
        return undefined
      }
    }
    const why = await commitError(s)
    expect(why).toContain("put back")
    expect(why).toContain("other users can change")
    isPutBack(before, r.dir, "runtime")
  })

  test("a crash on a new root", async () => {
    const { r } = await newRoot(tempDir())
    const res = await create(r, false)
    const parent = tempDir()
    const target = join(parent, "new")
    const s = await stageOf(res.output, target, false)
    s.opts = {
      step: (at) => {
        if (at === "in local-base.db") throw new Error("crash")
        return undefined
      }
    }
    await exitOf(s.commit())
    await ok(undo(target))
    expect(fs.existsSync(target)).toBe(false)
    expect(leftovers(parent)).toEqual([])
  })
})

describe("undo treats the journal as input", () => {
  const good = ".before-restore-20260101-000000"
  const cases: Record<string, readonly [(outside: string) => string, ((dir: string) => void) | undefined, string]> = {
    "a path out of the root as the old files": [
      () => `{"version":1,"before":"../../elsewhere"}`,
      undefined,
      "doesn't make"
    ],
    "an absolute path": [(o) => `{"version":1,"before":"${o}"}`, undefined, "doesn't make"],
    "a name off the list": [() => `{"version":1,"before":"${good}","had":["../../.ssh"]}`, undefined, "doesn't touch"],
    "a staging path": [(o) => `{"version":1,"before":"${good}","staging":"${o}"}`, undefined, "doesn't make"],
    "not a journal": [() => `nonsense`, undefined, "can't be read"],
    "an unknown field": [() => `{"version":1,"before":"${good}","delete":"everything"}`, undefined, "can't be read"],
    "old files in a directory others can reach": [
      () => `{"version":1,"before":"${good}"}`,
      (d) => {
        fs.mkdirSync(join(d, good))
        fs.chmodSync(join(d, good), 0o755)
      },
      "private directory"
    ],
    "old files that are a link": [
      () => `{"version":1,"before":"${good}"}`,
      (d) => fs.symlinkSync(tempDir(), join(d, good)),
      "private directory"
    ],
    "a link among the old files": [
      () => `{"version":1,"before":"${good}"}`,
      (d) => {
        fs.mkdirSync(join(d, good), 0o700)
        fs.symlinkSync("/etc/passwd", join(d, good, "ui-access.json"))
      },
      "link"
    ]
  }
  for (const [name, [journal, setup, want]] of Object.entries(cases)) {
    test(name, async () => {
      const parent = tempDir()
      const { r } = await newRoot(parent)
      const outside = join(parent, "outside")
      write(join(outside, "keep"), "keep")
      setup?.(r.dir)
      write(join(r.dir, RESTORE_JOURNAL_NAME), journal(outside))
      const before = tree(parent, "root/runtime")
      expect(text(await fail(undo(r.dir)))).toContain(want)
      expect(tree(parent, "root/runtime")).toBe(before)
    })
  }

  test("a planted journal on a fresh root can't delete a root", async () => {
    const { r } = await newRoot(tempDir())
    // It claims this root was new, and that nothing was there before.
    write(join(r.dir, RESTORE_JOURNAL_NAME), `{"version":1,"before":"${good}","newRoot":true}`)
    await ok(undo(r.dir))
    // What it can reach is on the constant list. Models, logs and the rest remain.
    for (const kept of ["models/llm/a.gguf", "logs/events.jsonl", "runs/run_1.json"]) {
      expect([kept, fs.existsSync(join(r.dir, kept))]).toEqual([kept, true])
    }
  })

  test("nothing to undo", async () => {
    const { r } = await newRoot(tempDir())
    expect(text(await fail(undo(r.dir)))).toContain("no unfinished restore")
  })

  test("a journal others can write is refused first", async () => {
    const { r } = await newRoot(tempDir())
    write(join(r.dir, RESTORE_JOURNAL_NAME), `{"version":1,"before":"${good}"}`)
    fs.chmodSync(join(r.dir, RESTORE_JOURNAL_NAME), 0o666)
    expect(text(await fail(openRoot(r.dir)))).toContain("other users can change it")
    expect(text(await fail(undo(r.dir)))).toContain("other users can change it")
  })
})
