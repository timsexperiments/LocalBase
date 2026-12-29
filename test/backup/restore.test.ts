// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a restore makes of a root, and where it may go. */
import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { Refused, stage } from "../../src/backup/backup.ts"
import { BEFORE_PREFIX, CHANGED_KEY_LINE, HELD_KEY_LINE, REVOKED_LINE, SIGN_OUT_LINE } from "../../src/backup/layout.ts"
import { modeAfterSettling, ModeStayedError } from "../../src/backup/restoreDatabase.ts"
import { ROWS_LEFT_OUT } from "../../src/backup/secrets.ts"
import { checkRootFiles } from "../../src/obs/rootfiles.ts"
import { RESTORE_JOURNAL_NAME } from "../../src/root/files.ts"
import { lockAs } from "../../src/root/lock.ts"
import { init, open as openRoot } from "../../src/root/root.ts"
import * as voices from "../../src/voices/voices.ts"
import {
  backedUpRoot,
  cleanUpAfterAll,
  editDB,
  entryOf,
  fail,
  goodBackup,
  inAnotherProcess,
  leftovers,
  newRoot,
  ok,
  refusalOf,
  reportOf,
  restored,
  type Scene,
  SECRET_HF,
  setScene,
  during,
  tempDir,
  testEnv,
  text,
  tree,
  VOICE_ID,
  withEnv,
  withStore,
  withUmask,
  works,
  write
} from "./helpers.ts"
import { HEAVY_WORK_MS } from "../timeouts.ts"

setDefaultTimeout(HEAVY_WORK_MS)

cleanUpAfterAll()

describe("a restored root", () => {
  test.each([0, 0o077])("is new, private and whole under umask %o", (mask) =>
    withUmask(mask, async () => {
      const { secret } = await newRoot()
      const parent = tempDir()
      const target = join(parent, "deep", "new")
      await ok((await ok(stage(await goodBackup(), target, false))).commit())
      expect(leftovers(parent)).toEqual([])
      const root = await ok(openRoot(target))
      expect(await ok(checkRootFiles(root.dir))).toEqual([])
      for (const name of ["", ...fs.readdirSync(target, { recursive: true }).map(String)]) {
        const info = fs.lstatSync(join(target, name))
        expect([name, info.mode & 0o777, info.uid]).toEqual([
          name,
          info.isDirectory() ? 0o700 : 0o600,
          process.getuid?.() ?? -1
        ])
      }
      const config = await withStore(root.db, (st) => st.loadConfig())
      expect([config.root, config.hfToken]).toEqual([root.dir, SECRET_HF])
      expect(await works(root.db, secret)).toBe(true)
      expect(fs.existsSync(voices.path(root.dir, VOICE_ID) ?? "")).toBe(true)
      expect(fs.readdirSync(target).filter((n) => /^(models|runs|service|\.before-restore.*)$/.test(n))).toEqual([])
    })
  )

  test("keeps the models, runs and logs of the one it replaces, and its settings aside", async () => {
    const { r, target, file } = await setScene()
    const model = join(target, "models/llm/a.gguf")
    const inode = fs.statSync(model).ino
    write(join(target, "catalog.d/later.json"), "{}")
    expect(text(await fail(stage(file, target, false)))).toContain("--replace")
    const { beforeDir } = await ok((await ok(stage(file, target, true))).commit())
    expect(fs.statSync(model).ino).toBe(inode)
    for (const kept of ["logs/events.jsonl", "runs/run_1.json", "runtime/ui-csrf.key", "service/manifest.json"]) {
      expect([kept, fs.existsSync(join(target, kept))]).toEqual([kept, true])
    }
    expect(fs.existsSync(join(target, "catalog.d/later.json"))).toBe(false)
    expect(fs.existsSync(join(beforeDir, "catalog.d/later.json"))).toBe(true)
    expect(beforeDir.startsWith(join(target, BEFORE_PREFIX))).toBe(true)
    expect(fs.statSync(beforeDir).mode & 0o777).toBe(0o700)
    await ok(openRoot(r.dir))
  })

  test("has no session, sign-in link or measurement that was put in the file", async () => {
    const { db } = await restored({
      onto: "a new root",
      file: [
        `INSERT INTO local_sessions (id, token_hash, created_at, last_seen_at, idle_expires_at, absolute_expires_at) VALUES ('crafted', 'crafted', 1, 9999999999, 9999999999, 9999999999)`,
        `INSERT INTO local_login_links (token_hash, created_at, expires_at) VALUES ('crafted', 1, 9999999999)`,
        `INSERT INTO settings (key, value, updated_at) VALUES ('access.first-run-link-shown', '1', 'x')`,
        `INSERT INTO model_observed_memory (model_id, artifact_sha256, launch_shape, peak_bytes, method, observed_at) VALUES ('m', 'crafted', 's', 1, 'm', 'x')`
      ]
    })
    await withStore(db, (st) =>
      Effect.gen(function* () {
        for (const table of ROWS_LEFT_OUT) {
          expect([table, yield* st.sql.unsafe(`SELECT COUNT(*) FROM ${table}`).values]).toEqual([table, [[0]]])
        }
        expect(yield* st.setting("access.first-run-link-shown")).toBeUndefined()
      })
    )
  })

  const user = (id: string, status: string) =>
    `INSERT INTO auth_users (id, status, created_at, updated_at) VALUES ('${id}', '${status}', 'x', 'x')`
  const email = (id: string) => `INSERT INTO auth_user_emails (user_id, email) VALUES ('${id}', 'moved@example.com')`

  test("keeps out whoever was removed or disabled since", async () => {
    const { report, db } = await restored({
      file: [
        user("removed", "active"),
        user("disabled", "active"),
        user("by-mail", "active"),
        email("by-mail"),
        user("was-pending", "pending"),
        user("gone", "active")
      ],
      root: [
        user("removed", "removed"),
        user("disabled", "disabled"),
        user("another-id", "removed"),
        email("another-id"),
        user("was-pending", "active")
      ]
    })
    expect(report).toMatchObject({ returningUsers: 1, userStatusesKept: 3, usersGoingBackToAnOlderStatus: 1 })
    expect(report.rules).toEqual([SIGN_OUT_LINE, HELD_KEY_LINE, REVOKED_LINE, CHANGED_KEY_LINE])
    const statuses = await withStore(db, (st) => st.sql.unsafe("SELECT id, status FROM auth_users").values)
    expect(Object.fromEntries(statuses.map(([id, status]) => [String(id), status]))).toMatchObject({
      removed: "removed",
      disabled: "disabled",
      "by-mail": "removed",
      "was-pending": "pending",
      gone: "active"
    })
  })

  test("the report counts keys by what they can do", async () => {
    const key = (id: string, more: string) =>
      `INSERT INTO api_keys (id, name, prefix, key_hash, created_at, last_rotated_at, scopes, ${more.split("=")[0]}) VALUES ('${id}', '${id}', 'p', '${id}', 'x', 'x', '[]', ${more.split("=")[1]})`
    const { keys, rules } = await reportOf({
      onto: "a new root",
      file: [key("a", "revoked_at='x'"), key("b", "revoked_at='x'"), key("c", "expires_at='2020-01-01T00:00:00.000Z'")]
    })
    expect(keys).toEqual({ total: 4, active: 1, revoked: 2, expired: 1 })
    expect(rules.join(" ")).toContain("revoked ones stay revoked")
  })
})

describe("the journal mode of a restored database", () => {
  const modeOf = (path: string) => [...fs.readFileSync(path).subarray(18, 20)]

  test.each(["a new root", "its root"] as const)("is the store's to choose, not the file's: onto %s", async (onto) => {
    const claiming = (e: Parameters<typeof editDB>[0]) => {
      editDB(e, "PRAGMA journal_mode=WAL")
      expect([...entryOf(e, "local-base.db").body.subarray(18, 20)]).toEqual([2, 2])
    }
    const honest = await restored({ onto })
    const claimed = await restored({ onto, entries: claiming })
    expect(modeOf(claimed.db)).toEqual(modeOf(honest.db))
    expect(await works(claimed.db, claimed.secret)).toBe(true)
  })

  test.each([
    ["delete", ""],
    ["WAL", "its journal mode stayed wal"],
    ["x\x1b[2Jy", "its journal mode didn't change"],
    ["", "its journal mode didn't change"]
  ])("SQLite answering %p is shown only in SQLite's own words", (answer, want) => {
    expect(modeAfterSettling(answer)?.message ?? "").toBe(want)
  })

  test.each<[Error, Scene["onto"], string]>([
    [
      new ModeStayedError({ mode: "wal" }),
      "a new root",
      "This backup's database can't be used: its journal mode stayed wal, so nothing was changed."
    ],
    [new Error("disk I/O error"), "its root", "The database can't be used: disk I/O error"]
  ])("a restore that can't settle it refuses: %s", async (err, onto, says) => {
    expect(await refusalOf({ onto, opts: { settle: () => Effect.fail(err) } })).toBe(says)
  })
})

describe("a restore refuses to go", () => {
  test("into a directory that isn't a root, over a file, or into another user's, / or the home folder", async () => {
    const d = tempDir()
    write(join(d, "photos/a.jpg"), "mine")
    write(join(d, "f"), "x")
    const before = tree(d)
    const refused = async (target: string, replace: boolean) =>
      text(await fail(stage(await goodBackup(), target, replace)))
    for (const replace of [false, true]) {
      expect(await refused(join(d, "photos"), replace)).toContain("not this LocalBase root")
    }
    expect(await refused(join(d, "f"), false)).toContain("not a directory")
    if (process.getuid?.() !== 0) await refused("/usr", false)
    for (const target of ["/", testEnv["HOME"] ?? "/"]) await refused(target, true)
    expect(tree(d)).toBe(before)
  })

  test("over an unfinished restore", async () => {
    const { r, res } = await backedUpRoot()
    write(join(r.dir, RESTORE_JOURNAL_NAME), "{}")
    expect(text(await fail(stage(res.output, r.dir, true)))).toContain("restore --undo")
  })

  const DEFAULT = " This is the default root, the one your installed LocalBase uses."
  const onDefaultRoot = <A>(f: (root: string) => Promise<A>) => {
    const home = tempDir()
    return withEnv({ HOME: home, LOCALBASE_ROOT: "" }, () => f(join(home, ".local/share/local-base")))
  }

  test.each([
    ["com.localbase.gateway.test", DEFAULT],
    ["com.localbase.gateway.test", ""],
    ["", DEFAULT],
    ["", ""]
  ])("over a running gateway, naming what stops it: service %p, note %p", async (service, note) => {
    await onDefaultRoot(async (defaultRoot) => {
      const root = await ok(init(note === "" ? join(tempDir(), "a root") : defaultRoot))
      const unlock = await ok(lockAs(root, "127.0.0.1", 1, service, service === "" ? "" : "a-token"))
      const why = await fail(stage(await goodBackup(), root.dir, true))
      expect(why).toBeInstanceOf(Refused)
      const cli = `local-base --root '${root.dir}'`
      expect(text(why)).toBe(
        service === ""
          ? `A gateway (pid ${process.pid}) started with local-base serve is running on ${root.dir}.${note} Stop it where it is running, with Ctrl-C or by ending that process. The service commands don't control it.`
          : `A gateway (pid ${process.pid}) is running on ${root.dir}.${note} Stop it first: ${cli} stop. That also disables the service, until you run: ${cli} start`
      )
      await ok(unlock)
    })
  })

  test("and other commands refuse a root while it runs there", async () => {
    await onDefaultRoot(async (target) => {
      let said = ""
      const s = await ok(stage(await goodBackup(), target, false))
      s.opts = during("before", () => (said = inAnotherProcess("open-root", target).out))
      await ok(s.commit())
      expect(said).toStartWith("REFUSED")
      expect(said).toContain(
        `A restore is running on '${target}'.${DEFAULT} Wait for it to finish, then run this again.`
      )
    })
  })
})
