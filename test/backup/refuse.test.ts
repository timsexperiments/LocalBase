// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a restore refuses, and what a backup refuses. */
import { describe, expect, setDefaultTimeout, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import * as zlib from "node:zlib"
import * as backup from "../../src/backup/backup.ts"
import { MAX_ENTRIES, MAX_FILE_BYTES, MAX_PATH_LENGTH, MAX_TOTAL_BYTES, maxBytesOf } from "../../src/backup/layout.ts"
import type { File, Manifest } from "../../src/backup/manifest.ts"
import { TYPE_REG, TYPE_SYMLINK } from "../../src/backup/tar.ts"
import { writableByOthers } from "../../src/root/secure.ts"
import {
  cleanUpAfterAll,
  type Entry,
  entryOf,
  fail,
  fileRefusal,
  goodBackup,
  manifestOf,
  newRoot,
  ok,
  refusalOf,
  reseal,
  restored,
  result,
  rewriteEntry,
  setManifest,
  tempDir,
  text,
  write
} from "./helpers.ts"
import { HEAVY_WORK_MS } from "../timeouts.ts"

setDefaultTimeout(HEAVY_WORK_MS)

cleanUpAfterAll()

type Edit = (e: Array<Entry>) => ReadonlyArray<Entry> | void

const entry = (name: string, body: string, header: Partial<Entry["header"]> = {}): Entry => ({
  header: { name, typeflag: TYPE_REG, mode: 0o600, size: body.length, mtime: 0, ...header },
  body: new TextEncoder().encode(body)
})
const adding =
  (path: string, header: Partial<Entry["header"]> = {}): Edit =>
  (e) => {
    const more = [...e, entry(backup.FILES_PREFIX + path, "{}", header)]
    reseal(more)
    return more
  }
const manifest =
  (change: (m: Manifest) => Partial<Manifest>): Edit =>
  (e) => {
    const m = manifestOf(e)
    setManifest(e, { ...m, ...change(m) })
  }
const firstFile = (change: (f: File) => Partial<File>) =>
  manifest((m) => ({ files: m.files.map((f, i) => (i === 0 ? { ...f, ...change(f) } : f)) }))
const listing = (n: number, path: (i: number) => string, size = 0) =>
  manifest((m) => ({
    files: [...m.files, ...Array.from({ length: n }, (_, i) => ({ path: path(i), size, sha256: "a".repeat(64) }))]
  }))
const voicePath = (i: number) => `voices/voice-${i.toString(16).padStart(12, "0")}.wav`

describe("a restore refuses a file with", () => {
  test.each<[string, Edit, string]>([
    ["a wrong hash", (e) => void entryOf(e, "ui-access.json").body.fill(120, 0, 1), "checksum"],
    ["an entry larger than its manifest says", firstFile((f) => ({ size: f.size - 1 })), "size the manifest says"],
    [
      "an entry its manifest does not list",
      (e) => [...e, entry(backup.FILES_PREFIX + "catalog.d/x.json", "{}")],
      "does not list"
    ],
    ["an entry twice", (e) => [...e, ...e.slice(1, 2)], "twice"],
    ["an entry missing", (e) => e.slice(0, -1), "is missing"],
    ["no manifest first", (e) => e.slice(1), "does not start with a manifest"],
    ["an entry outside files", (e) => [...e, entry("elsewhere", "x")], "should not"],
    [
      "a link",
      (e) => [
        ...e,
        entry(backup.FILES_PREFIX + "catalog.d/l.json", "", { typeflag: TYPE_SYMLINK, linkname: "/etc/passwd" })
      ],
      "not a plain file"
    ],
    ["a sparse entry", adding("catalog.d/s.json", { paxRecords: { "GNU.sparse.major": "1" } }), "sparse"],
    ["a path out of the root", adding("../../escape"), "can't hold"],
    ["an absolute path", adding("/etc/escape"), "can't hold"],
    ["a dotfile", adding("catalog.d/.hidden"), "can't hold"],
    ["a program in a catalog directory", adding("backends.d/run.sh"), "can't hold"],
    ["a file not on the list", adding("bin/llama-server"), "can't hold"],
    ["a -wal, which would be replayed", adding("local-base.db-wal"), "can't hold"],
    ["a path too long", listing(1, () => "catalog.d/" + "a".repeat(MAX_PATH_LENGTH)), "can't hold"],
    ["a file over the limit", firstFile(() => ({ size: MAX_FILE_BYTES + 1 })), "size a backup can't hold"],
    [
      "a total over the limit",
      listing(Math.floor(MAX_TOTAL_BYTES / maxBytesOf(voicePath(0))) + 1, voicePath, maxBytesOf(voicePath(0))),
      "larger than a backup can be"
    ],
    ["too many files", listing(MAX_ENTRIES + 1, (i) => `catalog.d/f${i}.json`), "more files"],
    ["no usable checksum", firstFile(() => ({ sha256: "nope" })), "checksum"],
    ["a newer format", manifest(() => ({ format: "localbase.backup/v3" })), "Upgrade LocalBase"],
    [
      "an unknown manifest field",
      (e) => {
        const m = e[0]
        if (m !== undefined)
          m.body = new TextEncoder().encode(Buffer.from(m.body).toString().slice(0, -1) + `,"extra":1}`)
      },
      "can't be read"
    ],
    [
      "no database",
      (e) => {
        const without = e.filter((x) => x !== entryOf(e, "local-base.db"))
        reseal(without)
        return without
      },
      "no database"
    ],
    [
      "a corrupt database",
      (e) => {
        entryOf(e, "local-base.db").body.fill(0xff, 4096, 12288)
        reseal(e)
      },
      "database"
    ],
    [
      "an invalid ui-access.json",
      rewriteEntry("ui-access.json", () => `{"provider":{"kind":"mystery"}}`),
      "ui-access.json"
    ],
    ["an invalid backend", rewriteEntry("backends.d/custom.json", () => `{"schema":"nope"}`), "backend"],
    [
      "a backend that isn't named as its file is",
      rewriteEntry("backends.d/custom.json", (b) => b.replace(`"id":"custom"`, `"id":"other"`)),
      "should be named"
    ],
    ["an invalid catalog entry", rewriteEntry("catalog.d/my-model.json", () => `{"modelId":1}`), "catalog"],
    [
      "a voice that isn't the recording its database names",
      (e) => {
        const voice = e.find((x) => x.header.name.startsWith(backup.FILES_PREFIX + "voices/"))
        if (voice !== undefined) voice.body = new TextEncoder().encode("another")
        reseal(e)
      },
      "voice"
    ]
  ])("%s", async (_, entries, says) => {
    expect(await refusalOf({ onto: "a new root", entries })).toContain(says)
  })

  /** Rewrites a table's stored definition, which no ordinary statement can. */
  const rewrite = (table: string, from: string, to: string) => [
    "PRAGMA writable_schema=ON",
    `UPDATE sqlite_master SET sql = replace(sql, '${from}', ${to}) WHERE name = '${table}'`
  ]
  const imported = (definition: string) =>
    `INSERT INTO imported_models (id, definition, created_at, updated_at) VALUES ('a', '${definition}', 'x', 'x')`
  const NAME = "name TEXT NOT NULL"
  const indexed = (rest: string) => [
    "DROP INDEX auth_roles_name_unique",
    `CREATE UNIQUE INDEX auth_roles_name_unique ON auth_roles ${rest}`
  ]

  test.each<[string, ReadonlyArray<string>, string]>([
    [
      "a CHECK that stops revoking",
      rewrite("api_keys", "revoked_at TEXT", "'revoked_at TEXT CHECK (revoked_at IS NULL)'"),
      "a table defined differently: api_keys"
    ],
    ["a COLLATE on a column", rewrite("api_keys", NAME, `'${NAME} COLLATE NOCASE'`), "defined differently: api_keys"],
    [
      "a non-breaking space, which makes NOT part of a type",
      rewrite("api_keys", NAME, "'name TEXT' || char(160) || 'NOT NULL'"),
      "defined differently: api_keys"
    ],
    [
      "a missing foreign key",
      rewrite("auth_role_permissions", " REFERENCES auth_roles(id) ON DELETE CASCADE", "''"),
      "a table defined differently: auth_role_permissions"
    ],
    ["an index in another order", indexed("(name DESC)"), "an index defined differently: auth_roles_name_unique"],
    ["an index with a condition", indexed("(name) WHERE name != ''"), "an index defined differently: auth_roles_name"],
    ["a missing index", ["DROP INDEX auth_roles_name_unique"], "a missing index: auth_roles_name_unique"],
    ["a missing table", ["DROP TABLE model_placements"], "a missing table: model_placements"],
    [
      "a generated column",
      ["ALTER TABLE api_keys ADD COLUMN evil TEXT GENERATED ALWAYS AS (name) VIRTUAL"],
      "a table defined differently: api_keys"
    ],
    ["an extra table", ["CREATE TABLE evil (id TEXT)"], "an unknown table: evil"],
    ["an extra index", ["CREATE INDEX evil ON api_keys (name)"], "an unknown index: evil"],
    ["a view", ["CREATE VIEW evil AS SELECT * FROM api_keys"], "an unknown view: evil"],
    [
      "a trigger",
      ["CREATE TRIGGER evil AFTER UPDATE ON auth_roles BEGIN DELETE FROM api_keys; END"],
      "an unknown trigger: evil"
    ],
    ["no schema version", ["DROP TABLE schema_version"], "was not made by this version"],
    ["a newer schema", ["UPDATE schema_version SET version = 99"], "A newer LocalBase wrote this database"],
    ["a schema version that is not a number", ["UPDATE schema_version SET version = 'abc'"], "was not made by this"],
    [
      "rows pointing at nothing, which it counts and does not quote",
      [
        "PRAGMA foreign_keys=OFF",
        "INSERT INTO auth_role_permissions (role_id, permission) VALUES ('planted-row', 'a'), ('planted-row', 'b')",
        "INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b', 'planted-row', 'i', 's')"
      ],
      "auth_role_permissions: 2, auth_subject_role_bindings: 1"
    ],
    ["an imported model under another id", [imported(`{"id":"b"}`)], "imported model"],
    [
      "an imported model naming a path out",
      [
        imported(
          `{"id":"a","tasks":["chat"],"name":"a","variants":[{"id":"v","artifacts":[{"filename":"../../../evil","role":"primary","required":true,"source":{"kind":"url","url":"https://example.com/x"}}]}]}`
        )
      ],
      "imported model"
    ],
    [
      "an invalid access policy",
      [
        "INSERT INTO auth_roles (id, name, description, created_at, updated_at) VALUES ('r', ' not a valid name ', '', 'x', 'x')",
        "INSERT INTO auth_settings (id, default_role_id, updated_at) VALUES ('default', 'r', 'x')"
      ],
      "access policy"
    ]
  ])("a database with %s", async (_, file, says) => {
    const why = await refusalOf({ onto: "a new root", file })
    expect(why).toContain(says)
    expect(why).not.toContain("planted-row")
  })

  test("nothing wrong but spacing in a definition is restored", async () => {
    await restored({ onto: "a new root", file: rewrite("api_keys", NAME, "'name\n\t TEXT   NOT NULL'") })
  })

  test.each<[string, (good: Buffer) => Uint8Array, string]>([
    ["only half of it there", (b) => b.subarray(0, b.length / 2), "damaged"],
    ["no backup in it", () => Buffer.from("hello"), "not a LocalBase backup"],
    ["data after its end", (b) => Buffer.concat([b, Buffer.from("more")]), "after its end"],
    [
      "data after the archive in it",
      (b) => zlib.gzipSync(Buffer.concat([zlib.gunzipSync(b), Buffer.from("hidden after the end")])),
      "after its end"
    ]
  ])("%s", async (_, bytes, says) => {
    const file = join(tempDir(), "crafted" + backup.EXTENSION)
    write(file, bytes(fs.readFileSync(await goodBackup())))
    expect(await fileRefusal(file)).toContain(says)
  })

  test("a link in its place", async () => {
    const link = join(tempDir(), "link" + backup.EXTENSION)
    fs.symlinkSync(await goodBackup(), link)
    expect(await fileRefusal(link)).toContain("link")
  })

  test.each([0o666, 0o620, 0o602])("a mode of %o, if others could change it", async (mode) => {
    const loose = join(tempDir(), "loose" + backup.EXTENSION)
    fs.copyFileSync(await goodBackup(), loose)
    fs.chmodSync(loose, mode)
    const staged = await result(backup.stage(loose, join(tempDir(), "target"), false))
    if (staged._tag === "Success") staged.success.discard()
    const refused = staged._tag === "Failure" && text(staged.failure).includes("can change")
    expect(refused).toBe(writableByOthers(fs.lstatSync(loose)))
  })
})

describe("a backup refuses", () => {
  const createIn = async (output?: string) => {
    const { r } = await newRoot()
    return { r, made: await result(backup.create({ root: r, ...(output === undefined ? {} : { output }) })) }
  }
  const why = ({ made }: Awaited<ReturnType<typeof createIn>>) => (made._tag === "Failure" ? text(made.failure) : "")

  test("to overwrite a file", async () => {
    const taken = join(tempDir(), "taken" + backup.EXTENSION)
    write(taken, "keep me")
    expect(why(await createIn(taken))).toContain("never overwrites")
    expect(fs.readFileSync(taken, "utf8")).toBe("keep me")
  })

  test("a place inside the root, and its own folder when others can read it", async () => {
    const { r } = await newRoot()
    expect(text(await fail(backup.create({ root: r, output: join(r.dir, "b" + backup.EXTENSION) })))).toContain(
      "inside"
    )
    fs.mkdirSync(backup.defaultDir(r.dir), 0o755)
    fs.chmodSync(backup.defaultDir(r.dir), 0o755)
    expect(text(await fail(backup.create({ root: r })))).toContain("chmod 700")
  })

  test.each([0o777, 0o770, 0o1777])("a folder of mode %o, if others could change it", async (mode) => {
    const open = tempDir()
    fs.chmodSync(open, mode)
    const made = await createIn(join(open, "b" + backup.EXTENSION))
    expect(why(made).includes("can change")).toBe(writableByOthers(fs.lstatSync(open)))
    fs.chmodSync(open, 0o700)
  })

  test("nothing about a folder others can only read, and cautions", async () => {
    const readable = tempDir()
    fs.chmodSync(readable, 0o755)
    const { r } = await newRoot()
    const res = await ok(backup.create({ root: r, output: join(readable, "b" + backup.EXTENSION) }))
    expect(res.cautions.length).toBeGreaterThan(0)
  })

  test.each(["catalog.d/link.json", "backends.d/link.json", "voices/voice-000000000000.wav"])(
    "a link planted at %s",
    async (name) => {
      const outside = join(tempDir(), "outside")
      write(outside, "PLANTED_OUTSIDE")
      const { r } = await newRoot()
      fs.symlinkSync(outside, join(r.dir, name))
      const output = join(tempDir(), "b" + backup.EXTENSION)
      expect(text(await fail(backup.create({ root: r, output })))).toContain("link")
      expect(fs.existsSync(output)).toBe(false)
    }
  )
})
