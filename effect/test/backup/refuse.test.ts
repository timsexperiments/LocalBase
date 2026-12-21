// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a restore refuses, and what a backup refuses (backup_test.go). */
import { Database } from "bun:sqlite"
import { beforeAll, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import * as zlib from "node:zlib"
import * as backup from "../../src/backup/backup.ts"
import { stage } from "../../src/backup/backup.ts"
import {
  FORMER_LOG,
  MAX_ENTRIES,
  MAX_FILE_BYTES,
  MAX_PATH_LENGTH,
  MAX_TOTAL_BYTES,
  maxBytesOf
} from "../../src/backup/layout.ts"
import { TYPE_CHAR, TYPE_REG, TYPE_SYMLINK } from "../../src/backup/tar.ts"
import { writableByOthers } from "../../src/root/secure.ts"
import * as Store from "../../src/store/store.ts"
import { makeClient } from "../../src/store/sqlite.ts"
import {
  cleanUpAfterAll,
  create,
  editDB,
  type Entry,
  fail,
  leftovers,
  manifestOf,
  newRoot,
  ok,
  pack,
  read,
  reseal,
  restore,
  result,
  setManifest,
  tempDir,
  text,
  tree,
  write
} from "./helpers.ts"

cleanUpAfterAll()

const regular = (name: string, body: string): Entry => ({
  header: { name, typeflag: TYPE_REG, mode: 0o600, size: body.length, mtime: 0 },
  body: new TextEncoder().encode(body)
})

const named = (e: Array<Entry>, name: string, body: string | ((b: string) => string)) => {
  for (const x of e) {
    if (x.header.name !== backup.FILES_PREFIX + name) continue
    x.body = new TextEncoder().encode(typeof body === "string" ? body : body(Buffer.from(x.body).toString()))
  }
}

const crafted = (e: ReadonlyArray<Entry>): string => {
  const p = join(tempDir(), "crafted" + backup.EXTENSION)
  pack(p, e)
  return p
}

const refusal = async (file: string, target = join(tempDir(), "target")) => text(await fail(stage(file, target, false)))

describe("what a restore refuses", () => {
  let good = ""
  let goodBare = ""
  beforeAll(async () => {
    const { r } = await newRoot(tempDir())
    good = (await create(r, false)).output
    goodBare = (await create(r, true)).output
  })

  const cases: Record<string, readonly [(e: Array<Entry>) => Array<Entry>, string]> = {
    "a wrong hash": [
      (e) => {
        const x = e[1]
        if (x !== undefined) x.body = new Uint8Array([120, ...x.body.slice(1)])
        return e
      },
      "checksum"
    ],
    "an entry larger than the manifest says": [
      (e) => {
        const m = manifestOf(e)
        setManifest(e, { ...m, files: m.files.map((f, i) => (i === 0 ? { ...f, size: f.size - 1 } : f)) })
        return e
      },
      "size the manifest says"
    ],
    "an extra entry": [(e) => [...e, regular(backup.FILES_PREFIX + "catalog.d/extra.json", "{}")], "does not list"],
    "a duplicate entry": [(e) => [...e, ...e.slice(1, 2)], "twice"],
    "a missing entry": [(e) => e.slice(0, -1), "is missing"],
    "no manifest first": [(e) => e.slice(1), "does not start with a manifest"],
    "a link": [
      (e) => [
        ...e,
        {
          header: {
            name: backup.FILES_PREFIX + "catalog.d/l.json",
            typeflag: TYPE_SYMLINK,
            linkname: "/etc/passwd",
            mode: 0o777,
            size: 0,
            mtime: 0
          },
          body: new Uint8Array()
        }
      ],
      "not a plain file"
    ],
    "a device": [
      (e) => [
        ...e,
        {
          header: { name: backup.FILES_PREFIX + "catalog.d/d", typeflag: TYPE_CHAR, mode: 0o600, size: 0, mtime: 0 },
          body: new Uint8Array()
        }
      ],
      "not a plain file"
    ],
    ...Object.fromEntries(
      [
        ["a path out of the root", "../../escape"],
        ["an absolute path", "/etc/escape"],
        ["a dotfile that isn't the adoption log", "catalog.d/.hidden"],
        ["a program in a catalog directory", "backends.d/run.sh"],
        ["a file not on the list", "bin/llama-server"]
      ].map(([name, path]) => [
        name,
        [
          (e: Array<Entry>) => {
            const out = [...e, regular(backup.FILES_PREFIX + path, "x")]
            reseal(out)
            return out
          },
          "can't hold"
        ] as const
      ])
    ),
    "an entry outside files": [(e) => [...e, regular("elsewhere", "x")], "should not"],
    "a newer format": [
      (e) => {
        setManifest(e, { ...manifestOf(e), format: "localbase.backup/v2" })
        return e
      },
      "Upgrade LocalBase"
    ],
    "an unknown format": [
      (e) => {
        setManifest(e, { ...manifestOf(e), format: "something else" })
        return e
      },
      "unknown format"
    ],
    "an unknown manifest field": [
      (e) => {
        const x = e[0]
        if (x !== undefined)
          x.body = new TextEncoder().encode(Buffer.from(x.body).toString().slice(0, -1) + `,"extra":1}`)
        return e
      },
      "can't be read"
    ],
    "a file over the limit": [
      (e) => {
        const m = manifestOf(e)
        setManifest(e, { ...m, files: m.files.map((f, i) => (i === 0 ? { ...f, size: MAX_FILE_BYTES + 1 } : f)) })
        return e
      },
      "size a backup can't hold"
    ],
    "a total over the limit": [
      (e) => {
        const m = manifestOf(e)
        const voice = maxBytesOf("voices/voice-000000000000.wav")
        const files = [...m.files]
        for (let i = 0; i <= Math.floor(MAX_TOTAL_BYTES / voice); i++) {
          files.push({
            path: `voices/voice-${i.toString(16).padStart(12, "0")}.wav`,
            size: voice,
            sha256: "a".repeat(64)
          })
        }
        setManifest(e, { ...m, files })
        return e
      },
      "larger than a backup can be"
    ],
    "too many files": [
      (e) => {
        const m = manifestOf(e)
        const files = [...m.files]
        for (let i = 0; i <= MAX_ENTRIES; i++)
          files.push({ path: `catalog.d/f${i}.json`, size: 0, sha256: "a".repeat(64) })
        setManifest(e, { ...m, files })
        return e
      },
      "more files"
    ],
    "a path too long": [
      (e) => {
        const m = manifestOf(e)
        setManifest(e, {
          ...m,
          files: [...m.files, { path: "catalog.d/" + "a".repeat(MAX_PATH_LENGTH), size: 0, sha256: "a".repeat(64) }]
        })
        return e
      },
      "can't hold"
    ],
    "no usable checksum": [
      (e) => {
        const m = manifestOf(e)
        setManifest(e, { ...m, files: m.files.map((f, i) => (i === 0 ? { ...f, sha256: "nope" } : f)) })
        return e
      },
      "checksum"
    ],
    "no database": [
      (e) => {
        const out = e.filter((x) => x.header.name !== backup.FILES_PREFIX + "local-base.db")
        reseal(out)
        return out
      },
      "no database"
    ],
    "a corrupt database": [
      (e) => {
        for (const x of e) {
          if (x.header.name !== backup.FILES_PREFIX + "local-base.db") continue
          for (let j = 4096; j < 12288 && j < x.body.length; j++) x.body[j] = 0xff
        }
        reseal(e)
        return e
      },
      "database"
    ],
    "an invalid ui-access.json": [
      (e) => {
        named(e, "ui-access.json", `{"provider":{"kind":"mystery"}}`)
        reseal(e)
        return e
      },
      "ui-access.json"
    ],
    "an invalid backend": [
      (e) => {
        named(e, "backends.d/custom.json", `{"schema":"nope"}`)
        reseal(e)
        return e
      },
      "backend"
    ],
    "a backend named like a built-in": [
      (e) => {
        named(e, "backends.d/custom.json", (b) => b.replace(`"id":"custom"`, `"id":"other"`))
        reseal(e)
        return e
      },
      "should be named"
    ],
    "an invalid catalog entry": [
      (e) => {
        named(e, "catalog.d/my-model.json", `{"modelId":1}`)
        reseal(e)
        return e
      },
      "catalog"
    ],
    "a voice that doesn't match": [
      (e) => {
        for (const x of e) {
          if (x.header.name.startsWith(backup.FILES_PREFIX + "voices/")) x.body = new TextEncoder().encode("another")
        }
        reseal(e)
        return e
      },
      "voice"
    ],
    "a bad imported model": [
      (e) => {
        editDB(
          e,
          `INSERT INTO imported_models (id, definition, created_at, updated_at) VALUES ('a', '{"id":"b"}', 'x', 'x')`
        )
        return e
      },
      "imported model"
    ],
    "an imported model naming a path out": [
      (e) => {
        editDB(
          e,
          `INSERT INTO imported_models (id, definition, created_at, updated_at) VALUES ('a', '{"id":"a","tasks":["chat"],"name":"a","variants":[{"id":"v","artifacts":[{"filename":"../../../evil","role":"primary","required":true,"source":{"kind":"url","url":"https://example.com/x"}}]}]}', 'x', 'x')`
        )
        return e
      },
      "imported model"
    ],
    "an invalid access policy": [
      (e) => {
        editDB(
          e,
          `INSERT INTO auth_roles (id, name, description, created_at, updated_at) VALUES ('r', ' not a valid name ', '', 'x', 'x')`,
          `INSERT OR REPLACE INTO auth_settings (id, default_role_id, updated_at) VALUES ('default', 'r', 'x')`
        )
        return e
      },
      "access policy"
    ],
    "a newer migration level": [
      (e) => {
        editDB(e, `INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES ('future', 99999999999999)`)
        return e
      },
      "newer LocalBase"
    ],
    "a newer Go schema": [
      (e) => {
        editDB(e, `UPDATE go_schema SET version = 99`)
        return e
      },
      "newer LocalBase"
    ],
    // Go scans the version into an int, so text or a fraction there is a failed read, not a version.
    "a Go schema version that is not a number": [
      (e) => {
        editDB(e, `UPDATE go_schema SET version = 'abc'`)
        return e
      },
      "The database can't be read: "
    ],
    "a Go schema version with a fraction": [
      (e) => {
        editDB(e, `UPDATE go_schema SET version = 1.5`)
        return e
      },
      "The database can't be read: "
    ]
  }

  for (const [name, [edit, want]] of Object.entries(cases)) {
    test(name, async () => {
      const parent = tempDir()
      const target = join(parent, "target")
      const before = tree(parent)
      const file = crafted(edit(await read(good)))
      expect(await refusal(file, target)).toContain(want)
      expect(tree(parent)).toBe(before)
      expect(leftovers(parent)).toEqual([])
    })
  }

  const refuseBytes = (name: string, bytes: () => Uint8Array, want: string) =>
    test(name, async () => {
      const parent = tempDir()
      const file = join(tempDir(), "crafted" + backup.EXTENSION)
      fs.writeFileSync(file, bytes(), { mode: 0o600 })
      expect(await refusal(file, join(parent, "target"))).toContain(want)
      expect(leftovers(parent)).toEqual([])
    })
  const raw = () => new Uint8Array(fs.readFileSync(good))
  refuseBytes("a truncated file", () => raw().slice(0, Math.floor(raw().length / 2)), "damaged")
  refuseBytes("not a backup", () => new TextEncoder().encode("hello"), "not a LocalBase backup")
  refuseBytes("data after the end", () => Buffer.concat([raw(), Buffer.from("more")]), "after its end")
  // Inside the tar, past its end.
  refuseBytes(
    "data after the tar",
    () => zlib.gzipSync(Buffer.concat([zlib.gunzipSync(raw()), Buffer.from("hidden after the end of the tar")])),
    "after its end"
  )

  test("a sparse entry", async () => {
    const e = await read(good)
    e.push({
      header: {
        name: backup.FILES_PREFIX + "catalog.d/s.json",
        typeflag: TYPE_REG,
        mode: 0o600,
        size: 2,
        mtime: 0,
        paxRecords: { "GNU.sparse.major": "1" }
      },
      body: new TextEncoder().encode("{}")
    })
    reseal(e)
    await refusal(crafted(e))
  })

  test("a file others can change", async () => {
    const loose = join(tempDir(), "loose" + backup.EXTENSION)
    fs.copyFileSync(good, loose)
    for (const mode of [0o666, 0o620, 0o602]) {
      fs.chmodSync(loose, mode)
      const info = fs.lstatSync(loose)
      const r = await result(stage(loose, join(tempDir(), "target"), false))
      const refused = r._tag === "Failure" && text(r.failure).includes("can change")
      expect([mode, refused]).toEqual([mode, writableByOthers(info)])
      if (r._tag === "Success") r.success.discard()
    }
  })

  test("a link to a file", async () => {
    const link = join(tempDir(), "link" + backup.EXTENSION)
    fs.symlinkSync(good, link)
    expect(await refusal(link)).toContain("link")
  })

  test("a bad adoption log", async () => {
    const e = await read(good)
    named(e, FORMER_LOG, "not an id, this is a sentence\n")
    reseal(e)
    expect(await refusal(crafted(e))).toContain("not a list of ids")
  })

  for (const [name, stmt] of Object.entries({
    "a trigger": `CREATE TRIGGER evil AFTER UPDATE ON auth_roles BEGIN INSERT INTO auth_users (id, status, created_at, updated_at) VALUES ('evil', 'active', 'x', 'x'); END`,
    "a view": `CREATE VIEW evil AS SELECT * FROM api_keys`,
    "an extra table": `CREATE TABLE evil (id TEXT)`,
    "an extra column": `ALTER TABLE api_keys ADD COLUMN evil TEXT`,
    "an extra index": `CREATE INDEX evil ON api_keys (name)`,
    "a generated column": `ALTER TABLE api_keys ADD COLUMN evil TEXT GENERATED ALWAYS AS (name) VIRTUAL`,
    "a trigger on SQLite's own table": `CREATE TRIGGER evil AFTER INSERT ON go_settings BEGIN DELETE FROM api_keys; END`
  })) {
    test(`a crafted schema: ${name}`, async () => {
      const e = await read(good)
      editDB(e, stmt)
      const parent = tempDir()
      const why = await refusal(crafted(e), join(parent, "target"))
      expect(why).toContain("does not make")
      expect(why).toContain("evil")
      expect(leftovers(parent)).toEqual([])
    })
  }

  // A table a migration makes must be there. A Go table may not be: those are added without raising a
  // version, so a real backup from before one lacks it, and opening the database creates it.
  test("a backup from before each Go table", async () => {
    for (const table of Store.goTables()) {
      const e = await read(goodBare)
      editDB(e, `DROP TABLE ${table}`)
      const target = join(tempDir(), "target")
      await restore(crafted(e), target, false)
      // (read-write: the system SQLite cannot open a database in write-ahead logging read-only with no -shm)
      const db = new Database(join(target, "local-base.db"))
      const present = db.query(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?`).values(table)
      db.close()
      expect([table, present[0]?.[0]]).toEqual([table, 1])
    }
  })

  for (const [name, stmt] of Object.entries({
    "a table a migration makes": `DROP TABLE auth_role_permissions`,
    "a column a migration makes": `ALTER TABLE api_keys DROP COLUMN revoked_at`
  })) {
    test(`a missing ${name}`, async () => {
      const e = await read(goodBare)
      editDB(e, stmt)
      expect(await refusal(crafted(e))).toContain("is missing")
    })
  }

  // A real older backup must not be refused: the check compares with what this build makes at the backup's
  // own level, so every level has to pass, and migrate on open.
  for (let level = 0; level <= Store.migrationCount(); level++) {
    test(`migration level ${level} is accepted`, async () => {
      const p = join(tempDir(), "older")
      const db = new Database(p)
      await ok(Effect.flatMap(makeClient(db, false), (sql) => Store.createSchemaAt(sql, level)))
      db.close()
      const body = new Uint8Array(fs.readFileSync(p))
      const e: Array<Entry> = []
      for (const x of await read(goodBare)) {
        if (x.header.name === backup.FILES_PREFIX + "local-base.db") x.body = body
        else if (x.header.name.startsWith(backup.FILES_PREFIX + "voices/")) continue // no row for it
        e.push(x)
      }
      reseal(e)
      const s = await ok(stage(crafted(e), join(tempDir(), "target"), false))
      s.discard()
    })
  }
})

describe("what a backup refuses", () => {
  test("places", async () => {
    const { r } = await newRoot(tempDir())
    const taken = join(tempDir(), "taken" + backup.EXTENSION)
    write(taken, "keep me")
    expect(text(await fail(backup.create({ root: r, output: taken })))).toContain("never overwrites")
    expect(fs.readFileSync(taken, "utf8")).toBe("keep me")
    expect(text(await fail(backup.create({ root: r, output: join(r.dir, "b" + backup.EXTENSION) })))).toContain(
      "inside the root"
    )
    for (const mode of [0o777, 0o770, 0o1777]) {
      const open = tempDir()
      fs.chmodSync(open, mode)
      // Whether a group counts is Security's rule: a group provably private to its owner doesn't.
      const info = fs.lstatSync(open)
      const res = await result(backup.create({ root: r, output: join(open, "b" + backup.EXTENSION) }))
      const refused = res._tag === "Failure" && text(res.failure).includes("can change")
      expect([mode, refused]).toEqual([mode, writableByOthers(info)])
      fs.chmodSync(open, 0o700)
    }
    const readable = tempDir()
    fs.chmodSync(readable, 0o755)
    const res = await ok(backup.create({ root: r, output: join(readable, "b" + backup.EXTENSION) }))
    expect(res.cautions.length).toBeGreaterThan(0)
    fs.mkdirSync(backup.defaultDir(r.dir), 0o755)
    fs.chmodSync(backup.defaultDir(r.dir), 0o755)
    expect(text(await fail(backup.create({ root: r })))).toContain("chmod 700")
  })

  test("planted links", async () => {
    const outside = join(tempDir(), "outside")
    write(outside, "PLANTED_OUTSIDE")
    for (const rel of ["catalog.d/link.json", "backends.d/link.json", "voices/voice-000000000000.wav"]) {
      const { r } = await newRoot(tempDir())
      fs.symlinkSync(outside, join(r.dir, ...rel.split("/")))
      const why = text(await fail(backup.create({ root: r, output: join(tempDir(), "b" + backup.EXTENSION) })))
      expect([rel, why]).toEqual([rel, expect.stringContaining("link")])
    }
  })
})
