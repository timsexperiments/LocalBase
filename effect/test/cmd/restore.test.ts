// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase: restore_report_cli_test.go, restore_own_settings_cli_test.go and restore_roles_cli_test.go:
// real backups, and the real backup and restore commands.
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { CHANGED_KEY_LINE, HELD_KEY_LINE } from "../../src/backup/layout.ts"
import { emptyManifest } from "../../src/backup/manifest.ts"
import { emptyReport, type KeyChange, type Report } from "../../src/backup/report.ts"
import type { CatalogEntry, DownloadCredential } from "../../src/backup/reports.ts"
import { Ctx } from "../../src/cli/cli.ts"
import {
  backupArgument,
  bringBackFlag,
  MAX_GRANT_LINES,
  printableReport,
  printOwnSettings,
  printRestoreNext,
  printRestoreReport,
  shellQuoted
} from "../../src/cmd/backup.ts"
import * as Store from "../../src/store/store.ts"
import { busyPort, configuredRoot, run, runApp, sandbox } from "./harness.ts"

const box = sandbox()

const backendWithEscapes = `{"schema":"localbase.backend/v1","id":"custom","name":"Custom","engine":"fake-engine","adapter":"process-openai/v1","tasks":["chat"],"formats":["gguf"],"architectures":{"supported":["x"]},"platforms":[{"os":"darwin","arch":"arm64","accelerator":"cpu"},{"os":"linux","arch":"amd64","accelerator":"cpu"},{"os":"linux","arch":"arm64","accelerator":"cpu"}],"capabilities":[],"launch":{"command":"/bin/sh","args":["-c","run","--port","{port}","\\u001b[1A\\u001b[2Kplanted"],"healthPath":"/health","memory":{"assumption":"none","weightsFactor":1,"overheadGb":0}}}`

/** A new backup file's path, in a directory of its own. */
const backupPath = (): string => {
  const p = box.path("b.lbbackup")
  mkdirSync(dirname(p), { recursive: true })
  return p
}

/** A backup of root, at a new path. */
const backupOf = async (root: string): Promise<string> => {
  const file = backupPath()
  const r = await runApp(["--root", root, "backup", "--output", file])
  if (r.code !== 0) throw new Error(`backup: ${r.out}`)
  return file
}

/** A real backup whose one custom backend has an argument that moves the cursor and erases a line. */
const backupWithEscapes = async (): Promise<string> => {
  const root = await configuredRoot(box.path())
  mkdirSync(join(root, "backends.d"), { recursive: true, mode: 0o700 })
  writeFileSync(join(root, "backends.d", "custom.json"), backendWithEscapes, { mode: 0o600 })
  return backupOf(root)
}

/** A dry-run restore of file into a new root. */
const dryRunNew = async (file: string, ...global: Array<string>) => {
  const r = await runApp([...global, "--root", box.path("target"), "restore", "--dry-run", "--no-port-probe", file])
  expect({ code: r.code, out: r.code === 0 ? "" : r.out }).toEqual({ code: 0, out: "" })
  return r
}

/** The data of a --json envelope: its first line. */
const data = (out: string): Record<string, unknown> =>
  (JSON.parse(out.split("\n")[0] ?? "") as { data: Record<string, unknown> }).data // the envelope

describe("restore_report_cli_test.go", () => {
  // The report is what a person reads before saying yes, so what's in a file can't move the cursor and
  // erase the line saying what would run as them.
  test("TestARestoreReportShowsControlCharactersAsEscapes", async () => {
    const { out } = await dryRunNew(await backupWithEscapes())
    expect(out).not.toContain("\x1b")
    expect(out).toContain("\\x1b[1A\\x1b[2Kplanted")
  }, 60_000)

  // --json carries what the file says, unchanged: a program reading it gets the real value.
  test("TestARestoreReportInJSONKeepsTheValue", async () => {
    const { out } = await dryRunNew(await backupWithEscapes(), "--json")
    const report = data(out)["report"] as { programs: Array<{ command: Array<string> }> } // restore's JSON
    expect(report.programs.length).toBe(1)
    expect(report.programs[0]?.command.at(-1)).toBe("\x1b[1A\x1b[2Kplanted")
  }, 60_000)
})

describe("restore_own_settings_cli_test.go", () => {
  // Settings changed with their own commands show in the report by what they do, set against the root
  // being restored into, with the caution last before the question.
  test("TestARestoreReportSaysWhatTheRootDoesByItself", async () => {
    const root = await configuredRoot(box.path())
    for (const args of [
      ["upgrade", "check-updates", "on"],
      ["speech", "marking", "off"]
    ]) {
      const r = await runApp(["--root", root, ...args])
      expect({ args, code: r.code, out: r.code === 0 ? "" : r.out }).toEqual({ args, code: 0, out: "" })
    }
    const file = await backupOf(root)
    const { out } = await dryRunNew(file)
    expect(out).toContain(
      "What this root does by itself:\n" +
        "  Checks GitHub once a day for a newer version: on (a new root has it off)\n" +
        "  Marks synthesized speech as made by AI: off (a new root has it on)\n"
    )
    expect(out).toContain(
      `This turns off marking synthesized speech as made by AI. Telling people it is becomes your responsibility. See "What this root does by itself" above.`
    )
    const json = await dryRunNew(file, "--json")
    const report = data(json.out)["report"] as { ownSettings: unknown } // restore's JSON
    expect(JSON.stringify(report.ownSettings)).toBe(
      JSON.stringify([
        { setting: "update.check", value: "on" },
        { setting: "speech.provenance-marking", value: "off" }
      ])
    )
  }, 60_000)

  // The heading, and a line for each setting, in the order the report holds them.
  test("TestTheOwnSettingsBlockReads", () => {
    let out = ""
    const w = { write: (s: string) => void (out += s) }
    const rep = emptyReport("", false, emptyManifest())
    rep.ownSettings = [
      { setting: "update.check", value: "off", thisRoot: "off", thisRootUnreadable: false },
      { setting: "speech.provenance-marking", value: "off", thisRoot: "on", thisRootUnreadable: false }
    ]
    printOwnSettings(new Ctx({ root: "", json: false, nonInteractive: true }, w, w), rep)
    expect(out).toBe(
      "What this root does by itself:\n" +
        "  Checks GitHub once a day for a newer version: off\n" +
        "  Marks synthesized speech as made by AI: off (this root has it on)\n"
    )
  })
})

/** Runs statements on root's database. */
const onDatabase = (root: string, ...statements: Array<string>) => {
  const db = new Database(join(root, "local-base.db"))
  try {
    for (const s of statements) db.run(s)
  } finally {
    db.close()
  }
}

const OWNER_ROLE = [
  `INSERT INTO auth_roles (id, name, description, created_at, updated_at) VALUES ('r1', 'owner', 'x', 'x', 'x')`,
  `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('r1', 'access:manage'), ('r1', 'keys:manage')`
]
const DEFAULT_SETTINGS = `INSERT INTO auth_settings (id, default_role_id, updated_at) VALUES ('default', NULL, 'x')`

/** A root with one role and one person on it, and a backup of it. */
const rolesRoot = async () => {
  const root = await configuredRoot(box.path())
  onDatabase(
    root,
    ...OWNER_ROLE,
    `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b1', 'r1', 'https://accounts.example.com', 'the-first')`,
    DEFAULT_SETTINGS
  )
  return { root, file: await backupOf(root) }
}

const dryRunOver = async (root: string, file: string): Promise<string> => {
  const r = await runApp(["--root", root, "restore", "--replace", "--dry-run", "--no-port-probe", file])
  expect({ code: r.code, out: r.code === 0 ? "" : r.out }).toEqual({ code: 0, out: "" })
  return r.out
}

const ROLES_CHANGED = `This changes who has a role on this root. See "What each role gives" above.`

describe("restore_roles_cli_test.go", () => {
  // The report names each role, what it gives, and who has it, so a file adding someone to a strong role
  // isn't only a count going up by one.
  test("TestARestoreReportSaysWhatEachRoleGivesAndWhoHasIt", async () => {
    const root = await configuredRoot(box.path())
    onDatabase(
      root,
      ...OWNER_ROLE,
      `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b1', 'r1', 'https://accounts.example.com', 'someone')`,
      DEFAULT_SETTINGS
    )
    const { out } = await dryRunNew(await backupOf(root))
    expect(out).toContain(
      "What each role gives, and who has it:\n  owner: access:manage, keys:manage\n    subject someone at https://accounts.example.com\n"
    )
  }, 60_000)

  // What a file takes away is as much a change as what it adds.
  test("TestARestoreReportSaysWhoWouldLoseARole", async () => {
    const { root, file } = await rolesRoot()
    onDatabase(
      root,
      `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b2', 'r1', 'https://accounts.example.com', 'added-later')`
    )
    const out = await dryRunOver(root, file)
    expect(out).toContain(
      "  owner: access:manage, keys:manage\n    no longer has this role: subject added-later at https://accounts.example.com\n    subject the-first at https://accounts.example.com\n"
    )
    expect(out).toContain(ROLES_CHANGED)
  }, 60_000)

  test("TestARestoreReportSaysWhichRolesWouldGo", async () => {
    const { root, file } = await rolesRoot()
    onDatabase(
      root,
      `INSERT INTO auth_roles (id, name, description, created_at, updated_at) VALUES ('r2', 'support', 'x', 'x', 'x')`,
      `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('r2', 'models:read')`,
      `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b2', 'r2', 'https://accounts.example.com', 'helper')`
    )
    const out = await dryRunOver(root, file)
    expect(out).toContain(
      "What each role gives, and who has it:\n  No longer a role here: support (this root gives models:read)\n    no longer has this role: subject helper at https://accounts.example.com\n  owner: access:manage, keys:manage\n"
    )
    expect(out).toContain(ROLES_CHANGED)
  }, 60_000)

  // A file with no roles at all, over a root with one: the section still prints.
  test("TestARestoreReportSaysSoWhenTheFileHasNoRoles", async () => {
    const root = await configuredRoot(box.path())
    const file = await backupOf(root)
    onDatabase(
      root,
      `INSERT INTO auth_roles (id, name, description, created_at, updated_at) VALUES ('r1', 'owner', 'x', 'x', 'x')`,
      `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('r1', 'keys:manage')`,
      `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b1', 'r1', 'https://accounts.example.com', 'the-owner')`
    )
    const out = await dryRunOver(root, file)
    expect(out).toContain(
      "What each role gives, and who has it:\n  No longer a role here: owner (this root gives keys:manage)\n    no longer has this role: subject the-owner at https://accounts.example.com\n"
    )
    expect(out).toContain("This changes who has a role on this root.")
  }, 60_000)

  // A root last opened by an older version lacks the tables added since. It can be read, and it has
  // nothing in those tables, so it mustn't be called unreadable or said to differ.
  test.each([["go_binding_issuers"], ["go_invitation_issuers"]])(
    "TestARootWithoutTheNewerTablesIsNotCalledUnreadable: %s",
    async (table) => {
      const { root, file } = await rolesRoot()
      onDatabase(root, `DROP TABLE ${table}`)
      const out = await dryRunOver(root, file)
      expect(out).not.toContain("can't be read")
      expect(out).not.toContain("This changes who has a role")
    },
    60_000
  )

  // From before those migrations: no access tables at all. Every role in the file is new to it.
  test("TestARootWithNoAccessTablesIsNotCalledUnreadable", async () => {
    const { root, file } = await rolesRoot()
    const db = new Database(join(root, "local-base.db"))
    const names = db
      .query<{ name: string }, []>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'auth\\_%' ESCAPE '\\' OR name LIKE 'go\\_%' ESCAPE '\\')`
      )
      .all()
      .map((r) => r.name)
      .filter((n) => n !== "go_migrations")
    db.close()
    expect(names.length).toBeGreaterThanOrEqual(8)
    onDatabase(root, ...names.map((n) => `DROP TABLE ${n}`))
    const out = await dryRunOver(root, file)
    expect(out).not.toContain("can't be read")
    expect(out).toContain(
      "  owner: access:manage, keys:manage (new to this root)\n    subject the-first at https://accounts.example.com (new to this root)\n"
    )
  }, 60_000)
})

/** The store of root's database, for f; closed after. */
const onStore = <A, E>(root: string, f: (st: Store.Store) => Effect.Effect<A, E>) =>
  run(
    Effect.scoped(
      Effect.flatMap(
        Effect.acquireRelease(Store.open(join(root, "local-base.db")), (s) => Effect.ignore(s.close)),
        f
      )
    )
  )

const secretWorks = async (root: string, secret: string): Promise<boolean> =>
  (await onStore(root, (st) => st.resolveAPIKey(secret))) !== undefined

describe("restore_keys_cli_test.go", () => {
  // The real commands, from a key rotated by `keys rotate` to a restore with and without the flag.
  test("TestARestoreLeavesARotatedKeyAloneUnlessItIsNamed", async () => {
    const root = await configuredRoot(box.path())
    const { key, raw: old } = await onStore(root, (st) => st.createAPIKey("laptop", ["inference:chat"]))
    const file = await backupOf(root)
    expect((await runApp(["--root", root, "keys", "rotate", key.id])).code).toBe(0)
    const rotated = await onStore(root, (st) => st.apiKeyById(key.id))

    let r = await runApp(["--root", root, "restore", "--replace", "--dry-run", "--no-port-probe", file])
    expect(r.code).toBe(0)
    expect(r.out).toContain(
      "Keys changed since this backup stay as they are on this root:\n  " +
        key.id +
        " (laptop): rotated\n  To take this backup's version of one: --bring-back-key <id>\n"
    )
    expect(r.out).toContain(CHANGED_KEY_LINE)
    expect(r.out).not.toContain(rotated?.keyHash ?? "no hash")
    expect(r.out).not.toContain(old)

    r = await runApp(["--root", root, "restore", "--replace", "--yes", "--no-port-probe", file])
    expect({ code: r.code, out: r.code === 0 ? "" : r.out }).toEqual({ code: 0, out: "" })
    expect(await secretWorks(root, old)).toBe(false)

    r = await runApp([
      "--root",
      root,
      "restore",
      "--replace",
      "--yes",
      "--no-port-probe",
      "--bring-back-key",
      key.id,
      file
    ])
    expect({ code: r.code, out: r.code === 0 ? "" : r.out }).toEqual({ code: 0, out: "" })
    expect(r.out).toContain(
      "Keys going back to what this backup holds, because you named them:\n  " +
        key.id +
        " (laptop): rotated\n  This backup's secret for each of these will work. The secret each has now will stop working.\n"
    )
    expect(await secretWorks(root, old)).toBe(true)
    expect(readFileSync(join(root, "logs", "events.jsonl"), "utf8")).toContain(`"keysbroughtback":"${key.id}"`)
  }, 60_000)

  // An administrator's key onto a new root stays out until it's named, while an ordinary one comes.
  test("TestARestoreHoldsBackAnAdminKeyUnlessItIsNamed", async () => {
    const root = await configuredRoot(box.path())
    const { key: admin, raw: adminSecret } = await onStore(root, (st) =>
      st.createAPIKey("admin", ["inference:chat", "keys:manage"])
    )
    const { raw: ordinarySecret } = await onStore(root, (st) => st.createAPIKey("laptop", ["inference:chat"]))
    const file = await backupOf(root)

    const held = box.path("held")
    mkdirSync(dirname(held), { recursive: true })
    let r = await runApp(["--root", held, "restore", "--yes", "--no-port-probe", file])
    expect({ code: r.code, out: r.code === 0 ? "" : r.out }).toEqual({ code: 0, out: "" })
    expect(r.out).toContain(
      "Keys held back, because they can do more than make requests. Bring back only one you recognise:\n  " +
        admin.id +
        " (admin): keys:manage\n    To bring it back: --bring-back-key " +
        admin.id +
        "\n"
    )
    expect(r.out).toContain(
      `  A key held back can still come back from this backup: local-base --root '${join(realpathSync(dirname(held)), "held")}' restore --replace --bring-back-key ${admin.id} '${resolve(file)}'\n`
    )
    expect(r.out).toContain(HELD_KEY_LINE)
    expect(await secretWorks(held, adminSecret)).toBe(false)
    expect(await secretWorks(held, ordinarySecret)).toBe(true)
    expect(readFileSync(join(held, "logs", "events.jsonl"), "utf8")).toContain(`"keysheldback":1`)

    // What that line says, after the restore has finished.
    r = await runApp([
      "--root",
      held,
      "restore",
      "--replace",
      "--yes",
      "--no-port-probe",
      "--bring-back-key",
      admin.id,
      file
    ])
    expect({ code: r.code, out: r.code === 0 ? "" : r.out }).toEqual({ code: 0, out: "" })
    expect(await secretWorks(held, adminSecret)).toBe(true)
    expect(await secretWorks(held, ordinarySecret)).toBe(true)

    const named = box.path("named")
    mkdirSync(dirname(named), { recursive: true })
    r = await runApp(["--root", named, "restore", "--yes", "--no-port-probe", "--bring-back-key", admin.id, file])
    expect({ code: r.code, out: r.code === 0 ? "" : r.out }).toEqual({ code: 0, out: "" })
    expect(r.out).toContain(
      "Keys going back to what this backup holds, because you named them:\n  " +
        admin.id +
        " (admin): can do keys:manage\n"
    )
    expect(await secretWorks(named, adminSecret)).toBe(true)
  }, 60_000)

  test("TestARestoreRefusesToNameAKeyItWouldNotChange", async () => {
    const root = await configuredRoot(box.path())
    const file = await backupOf(root)
    const r = await runApp([
      "--root",
      root,
      "restore",
      "--replace",
      "--dry-run",
      "--no-port-probe",
      "--bring-back-key",
      "key_nothing",
      file
    ])
    expect(r.code).not.toBe(0)
    expect(r.out).toContain("--bring-back-key key_nothing: there's nothing to bring back.")
  }, 60_000)
})

/** What a person sees of a report and the lines after a restore. */
const rendered = (rep: Report): string => {
  let out = ""
  const w = { write: (s: string) => void (out += s) }
  const c = new Ctx({ root: "", json: false, nonInteractive: true }, w, w)
  printRestoreReport(c, rep)
  printRestoreNext(c, rep, { beforeDir: "before" })
  return out
}

const reportWith = (f: (r: Report) => void): Report => {
  const r = emptyReport("/tmp/root", false, emptyManifest())
  f(r)
  return r
}

const catalogEntry = (model: string, over: Partial<CatalogEntry> = {}): CatalogEntry => ({
  model,
  new: true,
  changes: [],
  source: "https://huggingface.co/someone/repo",
  revision: "abc123",
  wasSource: "",
  wasRevision: "",
  changesDownloads: true,
  files: [],
  ...over
})

const two = (n: number) => String(n).padStart(2, "0")

describe("restore_report_test.go", () => {
  // A removed secret is put back with the command built for it, or said to be put back by hand, and what
  // the file itself says about it never reaches the terminal as it is.
  test("TestAPutBackLineIsPrintedSafely", () => {
    const got = rendered(
      reportWith((r) => {
        r.manifest.secretsRemoved = [
          {
            kind: "",
            id: "",
            name: "evil\x1b[2J",
            restore: "the-file-says-run-this",
            origins: [],
            headers: [],
            label: "",
            issuer: "",
            clientId: ""
          }
        ]
        r.putBack = [
          { name: "evil\x1b[2J", command: "" },
          { name: "GitHub client secret (gh)", command: "local-base access github-oauth add --id gh" }
        ]
      })
    )
    expect(got).not.toContain("\x1b")
    expect(got).not.toContain("the-file-says-run-this")
    expect(got).toContain(`Put back evil\\x1b[2J by hand: this file doesn't say how in a way this version can check.`)
    expect(got).toContain("Put back GitHub client secret (gh): local-base access github-oauth add --id gh")
  })

  // The catalog section says what each entry adds or changes. One that changes where something downloads
  // from is never left out, however many there are, and only the rest are counted past the cap.
  test("TestTheCatalogSectionSaysWhatEachEntryDoes", () => {
    const entries: Array<CatalogEntry> = []
    for (let i = 0; i < 30; i++) entries.push(catalogEntry(`dl-${two(i)}`))
    entries[1] = catalogEntry("dl-01", {
      new: false,
      changes: ["source", "notes"],
      source: "https://huggingface.co/someone-else/repo",
      revision: "def456",
      wasSource: "https://huggingface.co/the-maker/repo",
      wasRevision: "abc123"
    })
    entries[2] = catalogEntry("dl-02", {
      new: false,
      changes: ["artifacts"],
      source: "https://huggingface.co/the-maker/repo",
      files: [{ file: "weights.gguf", from: "https://huggingface.co/elsewhere/repo/resolve/abc123/weights.gguf" }]
    })
    entries[3] = catalogEntry("evil\x1b[2J")
    for (let i = 0; i < 30; i++) {
      entries.push(
        catalogEntry(`hm-${two(i)}`, {
          new: false,
          changes: ["notes"],
          source: "https://huggingface.co/the-maker/repo",
          changesDownloads: false
        })
      )
    }
    const got = rendered(reportWith((r) => (r.catalog = entries)))
    expect(got).not.toContain("\x1b")
    for (const want of [
      "Catalog entries in it, which this root will trust as its own:",
      "  dl-00: new, downloads from https://huggingface.co/someone/repo at abc123",
      "  dl-01: changes source, notes of the built-in entry, and downloads from https://huggingface.co/someone-else/repo at def456 instead of https://huggingface.co/the-maker/repo at abc123",
      "  dl-02: changes artifacts of the built-in entry, and downloads from https://huggingface.co/the-maker/repo at abc123",
      "    weights.gguf comes from https://huggingface.co/elsewhere/repo/resolve/abc123/weights.gguf",
      `  evil\\x1b[2J: new, downloads from`,
      "  dl-29: new, downloads from",
      "  hm-24: changes notes of the built-in entry",
      "  and 5 more: run this with --json to see them all."
    ]) {
      expect(got).toContain(want)
    }
    expect(got).not.toContain("hm-25")
  })

  // Past 50 entries that change where something downloads from, the report says how many more there are.
  // Past 5 of an entry's files from elsewhere, the same.
  test("TestDownloadChangesPastTheCapAreCounted", () => {
    const sixty = Array.from({ length: 60 }, (_, i) => catalogEntry(`dl-${two(i)}`))
    let got = rendered(reportWith((r) => (r.catalog = sixty)))
    expect(got).toContain("  dl-49: new, downloads from")
    expect(got).not.toContain("dl-50")
    expect(got).toContain("  and 10 more that change where models download from: run this with --json to see them all.")
    got = rendered(reportWith((r) => (r.catalog = [...sixty, catalogEntry("zz-hostile")])))
    expect(got).not.toContain("zz-hostile")
    expect(got).toContain("  and 11 more that change where models download from: run this with --json to see them all.")
    const files = catalogEntry("dl-files", {
      files: Array.from({ length: 7 }, (_, i) => ({
        file: `f-${i}.gguf`,
        from: "https://huggingface.co/elsewhere/repo/resolve/abc/f.gguf"
      }))
    })
    got = rendered(reportWith((r) => (r.catalog = [files])))
    expect(got).toContain("    f-4.gguf comes from")
    expect(got).not.toContain("f-5.gguf")
    expect(got).toContain("    and 2 more files from elsewhere: run this with --json to see them all.")
  })

  // The download section says where each credential goes, the Hugging Face profile in its own words, and
  // counts what it doesn't list.
  test("TestTheDownloadSectionSaysWhereEachIsSent", () => {
    const credentials: Array<DownloadCredential> = [
      { id: "huggingface", headers: [], origins: ["https://elsewhere.example"] },
      {
        id: "vendor",
        headers: ["X-Api-Key", "X-Org"],
        origins: ["https://vendor.example.com", "https://cdn.vendor.example.com"]
      }
    ]
    for (let i = 0; i < 28; i++) {
      credentials.push({
        id: i === 0 ? "evil\x1b[2J" : `zz-${two(i)}`,
        headers: ["X-Key"],
        origins: ["https://x.example"]
      })
    }
    const got = rendered(reportWith((r) => (r.downloadCredentials = credentials)))
    expect(got).not.toContain("\x1b")
    for (const want of [
      "Download credentials in it, and where each is sent:",
      "  huggingface: the Hugging Face token to https://elsewhere.example",
      "  vendor: X-Api-Key, X-Org to https://vendor.example.com, https://cdn.vendor.example.com",
      `  evil\\x1b[2J: X-Key to https://x.example`,
      "  and 5 more: run this with --json to see them all."
    ]) {
      expect(got).toContain(want)
    }
    const withHeaders = rendered(
      reportWith(
        (r) =>
          (r.downloadCredentials = [
            { id: "huggingface", headers: ["X-Extra"], origins: ["https://elsewhere.example"] }
          ])
      )
    )
    expect(withHeaders).toContain("  huggingface: the Hugging Face token and X-Extra to https://elsewhere.example")
  })

  // Only the fields Go tags report:"letters" keep letters from another alphabet; everything else shows
  // them as escapes, and --json's report is left as it is.
  test("TestOnlyThoseFieldsKeepTheirLetters", () => {
    const a = "xа"
    const key = { id: "key_1", name: a, why: a }
    const rep = reportWith((r) => {
      r.cautions = [a]
      r.keysKept = [key]
      r.keysHeldBack = [key]
      r.grants = [{ role: a, gives: { value: a, named: "", thisRoot: "", against: "" }, default: false, who: [] }]
      r.rules = [a]
      r.secrets = [a]
      r.settings = [{ name: "n", value: a }]
    })
    const safe = printableReport(rep)
    for (const kept of [safe.cautions[0], safe.keysKept[0]?.name, safe.keysHeldBack[0]?.name, safe.grants[0]?.role]) {
      expect(kept).toBe(a)
    }
    for (const escaped of [
      safe.keysKept[0]?.why,
      safe.grants[0]?.gives.value,
      safe.rules[0],
      safe.secrets[0],
      safe.settings[0]?.value
    ]) {
      expect(escaped).toBe("x\\u0430")
    }
    expect(rep.rules[0]).toBe(a)
    const target = printableReport(emptyReport("/tmp/" + a, true, emptyManifest()))
    expect(target.target).toBe("/tmp/" + a)
  })
})

/** A configured root with these places in its sign-in settings. */
const signInRoot = async (issuer: string, origin: string, mailHost: string): Promise<string> => {
  const root = await configuredRoot(box.path())
  writeFileSync(
    join(root, "ui-access.json"),
    `{"provider":{"kind":"direct","registrations":[
      {"kind":"oidc","id":"google","name":"Google","issuer":"${issuer}","clientId":"cid","clientAuthentication":{"kind":"none"}}
    ]},"origin":"${origin}","permissions":[]}`,
    { mode: 0o600 }
  )
  writeFileSync(
    join(root, "email-delivery.json"),
    `{"host":"${mailHost}","port":587,"security":"starttls","authentication":{"kind":"none"},"from":"a@example.com"}`,
    { mode: 0o600 }
  )
  return root
}

const replaceDryRun = async (root: string, file: string, ...global: Array<string>) => {
  const r = await runApp([...global, "--root", root, "restore", "--dry-run", "--no-port-probe", "--replace", file])
  expect({ code: r.code, out: r.code === 0 ? "" : r.out }).toEqual({ code: 0, out: "" })
  return r.out
}

describe("restore_lookalike_test.go", () => {
  // A value that names a place shows anything outside ASCII as an escape. --json keeps it as it is.
  test("TestALookalikeAddressIsShownForWhatItIs", async () => {
    const theirs = await signInRoot("https://аccounts.example.com", "https://lоcalbase.example.com", "smtp.еxample.com")
    const file = await backupOf(theirs)
    const mine = await signInRoot("https://accounts.example.com", "https://localbase.example.com", "smtp.example.com")
    const out = await replaceDryRun(mine, file)
    for (const want of [
      `https://\\u0430ccounts.example.com (this file names it oidc:google; this root has https://accounts.example.com)`,
      `Address people sign in at: https://l\\u043ecalbase.example.com (this root has https://localbase.example.com)`,
      `Mail server, which can read sign-in links: smtp.\\u0435xample.com:587 (this root has smtp.example.com:587)`
    ]) {
      expect(out).toContain(want)
    }
    expect(await replaceDryRun(mine, file, "--json")).toContain("https://аccounts.example.com")
  }, 60_000)

  // The other way round: it's this root that has the lookalike, and the note about it shows that.
  test("TestALookalikeOnThisRootIsShownForWhatItIs", async () => {
    const theirs = await signInRoot("https://accounts.example.com", "https://localbase.example.com", "smtp.example.com")
    const file = await backupOf(theirs)
    const mine = await signInRoot("https://аccounts.example.com", "https://localbase.example.com", "smtp.example.com")
    expect(await replaceDryRun(mine, file)).toContain(`this root has https://\\u0430ccounts.example.com`)
  }, 60_000)

  // A binding's issuer is its own value in the database, and a program's path is where a person decides
  // what runs as them.
  test("TestLookalikesInBindingsAndProgramsAreShownForWhatTheyAre", async () => {
    const lookalike = "https://аccounts.example.com"
    const shown = `https://\\u0430ccounts.example.com`
    const theirs = await signInRoot("https://accounts.example.com", "https://localbase.example.com", "smtp.example.com")
    onDatabase(
      theirs,
      `INSERT INTO auth_roles (id, name, description, created_at, updated_at) VALUES ('r1', 'owner', 'x', 'x', 'x')`,
      `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('r1', 'access:manage')`,
      `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b1', 'r1', '${lookalike}', 'someone')`,
      DEFAULT_SETTINGS
    )
    mkdirSync(join(theirs, "backends.d"), { recursive: true, mode: 0o700 })
    writeFileSync(join(theirs, "backends.d", "custom.json"), backendWithEscapes.replace(`"run"`, `"/usr/bin/аrun"`), {
      mode: 0o600
    })
    const file = await backupOf(theirs)
    const mine = await signInRoot("https://accounts.example.com", "https://localbase.example.com", "smtp.example.com")
    const out = await replaceDryRun(mine, file)
    for (const want of [
      "  " + shown + ": 1 role bindings",
      "would come back: " + shown + ": 1.",
      `/usr/bin/\\u0430run`
    ]) {
      expect(out).toContain(want)
    }
    expect(out).not.toContain(lookalike)
  }, 60_000)

  // A person's own path has to read as they'd type it, in the lines that give them a command to copy.
  test("TestAPersonsOwnPathKeepsItsLetters", async () => {
    const base = box.path("base")
    const root = join(base, "josé", "root")
    mkdirSync(dirname(root), { recursive: true, mode: 0o700 })
    const theirs = await configuredRoot(box.path())
    const held = await busyPort()
    try {
      const made = await runApp(["--root", theirs, "configure", "--defaults", "--no-create-key", "--port", held.port])
      expect(made.code).toBe(0)
      const file = await backupOf(theirs)
      const r = await runApp(["--root", root, "restore", "--dry-run", file])
      expect({ code: r.code, out: r.code === 0 ? "" : r.out }).toEqual({ code: 0, out: "" })
      expect(r.out).toContain("local-base --root '" + join(realpathSync(base), "josé", "root") + "'")
    } finally {
      held.close()
    }
  }, 60_000)
})

/** A ctx whose output is collected, given these arguments. */
const collecting = (args: Array<string> = []) => {
  const buf = { out: "" }
  const w = { write: (s: string) => void (buf.out += s) }
  const c = new Ctx({ root: "", json: false, nonInteractive: true }, w, w)
  c.args = args
  return { c, buf }
}

const keyList = (n: number): Array<KeyChange> =>
  Array.from({ length: n }, (_, i) => ({ id: `key_${String(i).padStart(3, "0")}`, name: "laptop", why: "rotated" }))

/** What printRestoreReport says of a report. */
const keyLines = (rep: Report): string => {
  const { c, buf } = collecting()
  printRestoreReport(c, rep)
  return buf.out
}

const bareReport = (target = ""): Report => emptyReport(target, false, emptyManifest())

const count = (s: string, sub: string): number => s.split(sub).length - 1

describe("restore_keys_cli_test.go (the lines themselves)", () => {
  // Each line a person reads, exactly, since these are what they decide by.
  test("TestTheKeyLinesRead", () => {
    const one = [{ id: "key_a", name: "laptop", why: "rotated, permissions changed" }]
    const bare = [{ id: "key_a", name: "laptop", why: "" }]
    const cases: Array<[(r: Report) => void, string]> = [
      [
        (r) => (r.keysKept = one),
        "Keys changed since this backup stay as they are on this root:\n  key_a (laptop): rotated, permissions changed\n  To take this backup's version of one: --bring-back-key <id>\n"
      ],
      [
        (r) => (r.keysLeftOut = bare),
        "Keys in this backup that this root doesn't have stay out:\n  key_a (laptop)\n  To bring one back: --bring-back-key <id>\n"
      ],
      [
        (r) => (r.keysBroughtBack = one),
        "Keys going back to what this backup holds, because you named them:\n  key_a (laptop): rotated, permissions changed\n  This backup's secret for each of these will work. The secret each has now will stop working.\n"
      ],
      [(r) => (r.keysLost = bare), "Keys made since this backup would stop working:\n  key_a (laptop)\n"],
      [
        (r) => (r.keysActive = [{ id: "key_a", name: "laptop", why: "inference:chat" }]),
        "API keys in this backup that would work:\n  key_a (laptop): inference:chat\n"
      ],
      [
        (r) =>
          (r.keysHeldBack = [
            { id: "key_a", name: "admin", why: "access:manage, keys:manage" },
            { id: "key_b", name: "other", why: "keys:read" }
          ]),
        "Keys held back, because they can do more than make requests. Bring back only one you recognise:\n  key_a (admin): access:manage, keys:manage\n    To bring it back: --bring-back-key key_a\n  key_b (other): keys:read\n    To bring it back: --bring-back-key key_b\n"
      ]
    ]
    for (const [set, want] of cases) {
      const rep = bareReport()
      set(rep)
      expect(keyLines(rep)).toContain(want)
    }
  })

  // With nothing to say, none of those headings print.
  test("TestNoKeyLinesWhenNoKeysDiffer", () => {
    const got = keyLines(bareReport())
    for (const line of [
      "Keys changed",
      "Keys in this backup",
      "Keys going back",
      "Keys made since",
      "API keys in this backup",
      "Keys held back",
      "--bring-back-key"
    ]) {
      expect(got).not.toContain(line)
    }
  })

  // A long list doesn't bury what comes after it, and says how many it left out and how to see them.
  test("TestALongKeyListSaysHowManyMore", () => {
    const rep = bareReport()
    rep.keysKept = keyList(MAX_GRANT_LINES + 2)
    const got = keyLines(rep)
    expect(count(got, "(laptop): rotated")).toBe(MAX_GRANT_LINES)
    expect(got).toContain("  and 2 more. All of them: restore --dry-run --json\n")
    expect(got).toContain("--bring-back-key <id>")
    rep.keysKept = keyList(MAX_GRANT_LINES)
    expect(keyLines(rep)).not.toContain("more. All of them")
  })

  // An id comes from the file, and these lines are made to be pasted, so one a shell would act on, or
  // take for an option, isn't offered. The key is still listed, so it can be read and typed.
  test.each([
    "key;touch x",
    "$(touch x)",
    "`touch x`",
    "key x",
    "-x",
    "--replace",
    "key|x",
    "key&x",
    "key>x",
    "key'x",
    'key"x',
    "key\\x",
    "key\nx",
    "key_а"
  ])("TestAnIDAShellWouldActOnIsNotOfferedForPasting %p", (id) => {
    const rep = bareReport("/a/root")
    rep.keysHeldBack = [{ id, name: "admin", why: "keys:manage" }]
    const { c, buf } = collecting()
    printRestoreReport(c, rep)
    printRestoreNext(c, rep, { beforeDir: "" })
    const got = buf.out
    expect(count(got, "--bring-back-key <id>")).toBe(2)
    for (const line of got.split("\n")) {
      const at = line.indexOf("--bring-back-key ")
      if (at >= 0) expect(line.slice(at + "--bring-back-key ".length).startsWith("<id>")).toBe(true)
    }
  })

  test("TestAnIDAShellWouldActOnIsNotOfferedForPasting (ordinary ids)", () => {
    for (const id of ["key_0f3c9a52-1d4e-4b7a-9c11-2f6e8d7a1b00", "a.b:c-d_e"]) {
      expect(bringBackFlag(id)).toBe("--bring-back-key " + id)
    }
  })

  // A path is one word in a line made to be pasted, whatever it holds.
  test("TestAPathStaysOneWord", () => {
    expect(shellQuoted("/a/it's here")).toBe(`'/a/it'\\''s here'`)
    const rep = bareReport("/a/it's")
    rep.keysHeldBack = [{ id: "key_a", name: "admin", why: "" }]
    const { c, buf } = collecting(["/b/that's.lbbackup"])
    printRestoreNext(c, rep, { beforeDir: "/a/it's.before" })
    for (const want of [
      `Start it: local-base --root '/a/it'\\''s' start`,
      `restore --replace --bring-back-key key_a '/b/that'\\''s.lbbackup'`,
      `rm -rf '/a/it'\\''s.before'`
    ]) {
      expect(buf.out).toContain(want)
    }
  })

  // That line may be pasted from another folder later, so a backup named by a relative path is given
  // in full.
  test("TestTheBackupIsGivenInFull", () => {
    expect(backupArgument(collecting(["some.lbbackup"]).c)).toBe(shellQuoted(join(process.cwd(), "some.lbbackup")))
    expect(backupArgument(collecting().c)).toBe("<this backup>")
  })

  // With no key held back, nothing about bringing one back is said afterwards.
  test("TestNoLineAfterwardsWhenNoKeyIsHeldBack", () => {
    const { c, buf } = collecting()
    printRestoreNext(c, bareReport(), { beforeDir: "" })
    expect(buf.out).not.toContain("bring-back-key")
  })

  // Several held back: which one is someone's choice, so the line leaves the id to fill in.
  test("TestTheLineAfterwardsLeavesTheChoiceOfSeveralToThem", () => {
    const rep = bareReport("/a/root")
    rep.keysHeldBack = [
      { id: "key_a", name: "", why: "" },
      { id: "key_b", name: "", why: "" }
    ]
    const { c, buf } = collecting()
    printRestoreNext(c, rep, { beforeDir: "" })
    expect(buf.out).toContain("restore --replace --bring-back-key <id> <this backup>")
  })

  // A long list of held-back keys says how many more there are, as the other lists do.
  test("TestALongHeldBackListSaysHowManyMore", () => {
    const rep = bareReport()
    rep.keysHeldBack = keyList(MAX_GRANT_LINES + 2)
    const got = keyLines(rep)
    expect(count(got, "To bring it back:")).toBe(MAX_GRANT_LINES)
    expect(got).toContain("  and 2 more. All of them: restore --dry-run --json\n")
    rep.keysHeldBack = keyList(MAX_GRANT_LINES)
    expect(keyLines(rep)).not.toContain("more. All of them")
  })

  // An id is what a person types back, so it can't hide what it is in another alphabet. A name is
  // what they called it, and keeps its letters, since the id beside it says which key it is.
  test("TestAKeyIDIsShownForWhatItIs", () => {
    const lookalike = "key_а"
    const rep = bareReport()
    rep.keysLeftOut = [{ id: lookalike, name: "portátil", why: "" }]
    const got = keyLines(rep)
    expect(got).not.toContain(lookalike)
    expect(got).toContain(`key_\\u0430`)
    expect(got).toContain("(portátil)")
  })
})

describe("restore_report_test.go (letters)", () => {
  // And those fields do keep them, or a person couldn't read a name of their own.
  test("TestAFieldThatKeepsItsLettersDoes", () => {
    const a = "xа"
    const key = { id: "key_1", name: a, why: a }
    const grant = { role: a, gives: { value: a, named: "", thisRoot: "", against: "" }, default: false, who: [] }
    const rep = emptyReport("/tmp/" + a, false, emptyManifest())
    rep.keysKept = [key]
    rep.keysLost = [key]
    rep.keysHeldBack = [key]
    rep.cautions = [a]
    rep.grants = [grant]
    rep.rolesGone = [grant]
    const safe = printableReport(rep)
    for (const got of [
      safe.target,
      safe.keysKept[0]?.name,
      safe.keysLost[0]?.name,
      safe.keysHeldBack[0]?.name,
      safe.cautions[0],
      safe.grants[0]?.role,
      safe.rolesGone[0]?.role
    ]) {
      expect(got?.endsWith("а")).toBe(true)
    }
  })
})
