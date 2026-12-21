// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a root does by itself, carried by a backup and said by its report (own_settings_test.go). */
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import * as backup from "../../src/backup/backup.ts"
import { Refused } from "../../src/backup/backup.ts"
import { messageOf, refuse } from "../../src/backup/errors.ts"
import {
  backupOwnSettings,
  MARKING_OFF_CAUTION,
  MARKING_UNKNOWN_CAUTION,
  type OwnSetting,
  ownSettingText,
  ownSettingsReport,
  readOwnSettings
} from "../../src/backup/ownSettings.ts"
import { SPEECH_MARKING_KEY, speechMarking } from "../../src/runtime/speech.ts"
import { makeClient } from "../../src/store/sqlite.ts"
import { Checker } from "../../src/upgrade/check.ts"
import type { Report } from "../../src/backup/report.ts"
import {
  cleanUpAfterAll,
  create,
  editedBackup,
  fail,
  newRoot,
  ok,
  onRootDB,
  read,
  restore,
  stageReport,
  tempDir,
  text,
  withStore
} from "./helpers.ts"

cleanUpAfterAll()

const PLANTED_UPDATE_CACHE = [
  `INSERT OR REPLACE INTO go_settings (key, value, updated_at) VALUES ('update.latest', 'v99.0.0', 'x')`,
  `INSERT OR REPLACE INTO go_settings (key, value, updated_at) VALUES ('update.url', 'https://planted.example.com/release', 'x')`,
  `INSERT OR REPLACE INTO go_settings (key, value, updated_at) VALUES ('update.etag', '"planted-etag"', 'x')`,
  `INSERT OR REPLACE INTO go_settings (key, value, updated_at) VALUES ('update.checked-at', '2999-01-01T00:00:00Z', 'x')`
]
const CACHE_KEYS = ["update.latest", "update.url", "update.etag", "update.checked-at"]

const setting = (key: string, value: string) =>
  `INSERT OR REPLACE INTO go_settings (key, value, updated_at) VALUES ('${key}', '${value}', 'x')`

/** A real root holding these rows, and a backup of it. */
const rootWithSettings = async (...statements: ReadonlyArray<string>) => {
  const { r } = await newRoot(tempDir())
  await onRootDB(r.db, ...statements)
  return { rootDir: r.dir, file: (await create(r, false)).output }
}

/** Every stored setting of a database. (read-write: the system SQLite won't open one in WAL read-only without a -shm) */
const settingsIn = (path: string): Map<string, string> => {
  const db = new Database(path)
  try {
    return new Map(
      db
        .query("SELECT key, value FROM go_settings")
        .values()
        .map((r) => [String(r[0]), r[1] === null ? "" : String(r[1])])
    )
  } finally {
    db.close()
  }
}

const settingsInBackup = async (file: string) => {
  const e = (await read(file)).find((x) => x.header.name === backup.FILES_PREFIX + "local-base.db")
  if (e === undefined) throw new Error("no database in the backup")
  const p = join(tempDir(), "local-base.db")
  fs.writeFileSync(p, e.body, { mode: 0o600 })
  return settingsIn(p)
}

/** A source that answers every request with a failure, and counts them. Nothing reaches a network. */
const counting = () => {
  const c = { asked: 0 }
  return {
    c,
    src: {
      api: "https://api.github.com/repos/x/y/releases/latest",
      files: "",
      fetch: () => {
        c.asked++
        return Promise.reject(new Error("no network in this test"))
      }
    }
  }
}

describe("what the update check found", () => {
  // What the last check for a newer version found isn't a setting. A backup doesn't carry it, and a file that
  // does gets none of it onto a root.
  test("a backup leaves out what the update check found", async () => {
    const { file } = await rootWithSettings(setting("update.check", "on"), ...PLANTED_UPDATE_CACHE)
    const held = await settingsInBackup(file)
    for (const key of CACHE_KEYS) expect([key, held.has(key)]).toEqual([key, false])
    expect(held.get("update.check")).toBe("on")

    const bad = await editedBackup(file, ...PLANTED_UPDATE_CACHE)
    const target = join(tempDir(), "target")
    await restore(bad, target, false)
    const restored = settingsIn(join(target, "local-base.db"))
    for (const key of CACHE_KEYS) expect([key, restored.get(key)]).toEqual([key, undefined])
    const state = await withStore(
      join(target, "local-base.db"),
      (st) => new Checker(st, { api: "", files: "" }, "1.0.0", true).read
    )
    expect([state.updateAvailable, state.latest, state.url]).toEqual([false, undefined, undefined])
  })

  // A check time in the future would stop the daily check for good. After a restore, the check asks.
  test("a future check time in a file does not stop the check", async () => {
    const { file } = await rootWithSettings(setting("update.check", "on"))
    const bad = await editedBackup(file, ...PLANTED_UPDATE_CACHE)
    const target = join(tempDir(), "target")
    await restore(bad, target, false)
    const { c, src } = counting()
    const due = await withStore(join(target, "local-base.db"), (st) => new Checker(st, src, "1.0.0", true).checkIfDue)
    expect([due, c.asked]).toEqual([true, 1])
  })
})

const ownSetting = (rep: Report, key: string): OwnSetting =>
  rep.ownSettings.find((s) => s.setting === key) ?? {
    setting: "missing: " + key,
    value: "",
    thisRoot: "",
    thisRootUnreadable: false
  }

const own = (setting: string, value: string, thisRoot = "", thisRootUnreadable = false): OwnSetting => ({
  setting,
  value,
  thisRoot,
  thisRootUnreadable
})

describe("what the root does by itself", () => {
  const fileSays = [setting("update.check", "on"), setting(SPEECH_MARKING_KEY, "off")]

  test("the same", async () => {
    const { rootDir, file } = await rootWithSettings(...fileSays)
    const rep = await stageReport(file, rootDir, true)
    expect(ownSetting(rep, "update.check")).toEqual(own("update.check", "on", "on"))
    expect(ownSetting(rep, SPEECH_MARKING_KEY)).toEqual(own(SPEECH_MARKING_KEY, "off", "off"))
    expect(rep.cautions).not.toContain(MARKING_OFF_CAUTION)
    expect(rep.cautions).not.toContain(MARKING_UNKNOWN_CAUTION)
  })

  test("different", async () => {
    const { rootDir, file } = await rootWithSettings()
    const rep = await stageReport(await editedBackup(file, ...fileSays), rootDir, true)
    expect(ownSetting(rep, "update.check")).toEqual(own("update.check", "on", "off"))
    expect(ownSetting(rep, SPEECH_MARKING_KEY)).toEqual(own(SPEECH_MARKING_KEY, "off", "on"))
    expect(rep.cautions).toContain(MARKING_OFF_CAUTION)
  })

  test("a new root", async () => {
    const { file } = await rootWithSettings(...fileSays)
    const rep = await stageReport(file, join(tempDir(), "target"), false)
    expect(ownSetting(rep, "update.check")).toEqual(own("update.check", "on"))
    expect(ownSetting(rep, SPEECH_MARKING_KEY)).toEqual(own(SPEECH_MARKING_KEY, "off"))
    expect(rep.cautions).toContain(MARKING_OFF_CAUTION)
  })

  test("a root that can't be read", async () => {
    const { rootDir, file } = await rootWithSettings(...fileSays)
    for (const suffix of ["-wal", "-shm"]) fs.rmSync(join(rootDir, "local-base.db" + suffix), { force: true })
    fs.writeFileSync(join(rootDir, "local-base.db"), "not a database ".repeat(400), { mode: 0o600 })
    const rep = await stageReport(file, rootDir, true)
    for (const key of ["update.check", SPEECH_MARKING_KEY]) {
      const got = ownSetting(rep, key)
      expect([key, got.thisRootUnreadable, got.thisRoot]).toEqual([key, true, ""])
    }
    expect(rep.cautions).toContain(MARKING_UNKNOWN_CAUTION)
    expect(rep.cautions).not.toContain(MARKING_OFF_CAUTION)
  })

  test("a backup without them", async () => {
    const { rootDir, file } = await rootWithSettings(...fileSays)
    const bad = await editedBackup(
      file,
      `DELETE FROM go_settings WHERE key IN ('update.check', '${SPEECH_MARKING_KEY}')`
    )
    const rep = await stageReport(bad, rootDir, true)
    expect(ownSetting(rep, "update.check")).toEqual(own("update.check", "off", "on"))
    expect(ownSetting(rep, SPEECH_MARKING_KEY)).toEqual(own(SPEECH_MARKING_KEY, "on", "off"))
  })

  // The words a person reads, for each case.
  test("the lines read", () => {
    const u = "Checks GitHub once a day for a newer version: "
    const m = "Marks synthesized speech as made by AI: "
    for (const [s, newRoot, want] of [
      [own("update.check", "on", "off"), false, u + "on (this root has it off)"],
      [own("update.check", "off", "off"), false, u + "off"],
      [own("update.check", "on"), true, u + "on (a new root has it off)"],
      [own("update.check", "off"), true, u + "off"],
      [own("update.check", "on", "", true), false, u + "on (this root's setting can't be read)"],
      [own(SPEECH_MARKING_KEY, "off", "on"), false, m + "off (this root has it on)"],
      [own(SPEECH_MARKING_KEY, "on", "off"), false, m + "on (this root has it off)"],
      [own(SPEECH_MARKING_KEY, "on", "on"), false, m + "on"],
      [own(SPEECH_MARKING_KEY, "off"), true, m + "off (a new root has it on)"],
      [own(SPEECH_MARKING_KEY, "on"), true, m + "on"],
      [own(SPEECH_MARKING_KEY, "off", "", true), false, m + "off (this root's setting can't be read)"]
    ] as const) {
      expect(ownSettingText(s, newRoot)).toBe(want)
    }
    expect(MARKING_OFF_CAUTION).toBe(
      `This turns off marking synthesized speech as made by AI. Telling people it is becomes your responsibility. See "What this root does by itself" above.`
    )
    expect(MARKING_UNKNOWN_CAUTION).toBe(
      `This may turn off marking synthesized speech as made by AI, since this root's setting can't be read. See "What this root does by itself" above.`
    )
  })

  // Marking turned off is cautioned only when it changes something here, or might.
  test("turning speech marking off is cautioned", () => {
    const values = (marking: string) =>
      new Map([
        ["update.check", "off"],
        [SPEECH_MARKING_KEY, marking]
      ])
    const none = new Map<string, string>()
    const unreadable = new Error("unreadable")
    for (const [name, file, live, liveErr, newRoot, want] of [
      ["off over on", "off", values("on"), undefined, false, MARKING_OFF_CAUTION],
      ["off onto a new root", "off", none, undefined, true, MARKING_OFF_CAUTION],
      ["off over a root that can't be read", "off", none, unreadable, false, MARKING_UNKNOWN_CAUTION],
      ["off over off", "off", values("off"), undefined, false, ""],
      ["on over off", "on", values("off"), undefined, false, ""],
      ["on over on", "on", values("on"), undefined, false, ""],
      ["on onto a new root", "on", none, undefined, true, ""],
      ["on over a root that can't be read", "on", none, unreadable, false, ""]
    ] as const) {
      expect([name, ownSettingsReport(values(file), live, liveErr, newRoot).caution]).toEqual([name, want])
    }
  })

  // The report takes each value the way the code that acts on it does.
  for (const raw of [undefined, "on", "off", "OFF", "On", "", "yes", " off", "off ", "0"]) {
    test(`the report reads settings as their readers do: ${raw === undefined ? "absent" : JSON.stringify(raw)}`, async () => {
      await withStore(join(tempDir(), "local-base.db"), (st) =>
        Effect.gen(function* () {
          if (raw !== undefined) {
            for (const key of ["update.check", SPEECH_MARKING_KEY]) yield* st.setSetting(key, raw)
          }
          const got = yield* readOwnSettings(st.sql)
          const onOff = (b: boolean) => (b ? "on" : "off")
          const check = yield* new Checker(st, { api: "", files: "" }, "1.0.0", true).enabled
          expect(got.get("update.check")).toBe(onOff(check))
          expect(got.get(SPEECH_MARKING_KEY)).toBe(onOff(yield* speechMarking(st)))
        })
      )
    })
  }
})

describe("reading the settings", () => {
  const ownSettingsOf = (setup: string) => {
    const db = new Database(join(tempDir(), "old.db"))
    db.run(setup)
    return { db, read: Effect.flatMap(makeClient(db, false), (sql) => readOwnSettings(sql)) }
  }

  // A database older than the settings table has the defaults, and says so rather than failing.
  test("a database without settings has the defaults", async () => {
    const { db, read } = ownSettingsOf(`CREATE TABLE something_else (x)`)
    try {
      const got = await ok(read)
      expect([got.get("update.check"), got.get(SPEECH_MARKING_KEY)]).toEqual(["off", "on"])
    } finally {
      db.close()
    }
  })

  // A settings table that is there and can't be read is an error, not the defaults.
  test("a failed read of the settings is an error", async () => {
    const { db, read } = ownSettingsOf(`CREATE TABLE go_settings (key TEXT PRIMARY KEY)`)
    try {
      await fail(read)
    } finally {
      db.close()
    }
  })

  // A backup whose own settings can't be read is refused, in these words, quoting the error escaped.
  test("a backup whose settings can't be read is refused", async () => {
    const { db, read } = ownSettingsOf(`CREATE TABLE go_settings (key TEXT PRIMARY KEY)`)
    try {
      const readErr = await fail(read)
      const err = await fail(Effect.flatMap(makeClient(db, false), (sql) => backupOwnSettings(sql)))
      expect(err).toBeInstanceOf(Refused)
      expect(text(err)).toBe("The settings in this backup can't be read: " + messageOf(readErr))
    } finally {
      db.close()
    }
    expect(refuse("The settings in this backup can't be read: %v", new Error("x\x1b[2K\ny")).message).toBe(
      `The settings in this backup can't be read: x\\x1b[2K\\ny`
    )
  })
})
