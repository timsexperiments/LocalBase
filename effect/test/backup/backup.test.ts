// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a backup holds and leaves out (backup_test.go). */
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { dirname, join, basename } from "node:path"
import * as backup from "../../src/backup/backup.ts"
import { load as loadCatalog } from "../../src/catalog/catalog.ts"
import { open as openRoot } from "../../src/root/root.ts"
import * as voices from "../../src/voices/voices.ts"
import { abandoned, newTemporary, TEMPORARY_PREFIX, TEMPORARY_RE } from "../../src/backup/layout.ts"
import {
  ALL_SECRETS,
  cleanUpAfterAll,
  create,
  fail,
  newRoot,
  ok,
  read,
  restore,
  SECRET_OIDC,
  tempDir,
  text,
  tree,
  VOICE_ID,
  withStore,
  write
} from "./helpers.ts"

cleanUpAfterAll()

const joined = (entries: ReadonlyArray<{ body: Uint8Array }>): string =>
  entries.map((e) => Buffer.from(e.body).toString("latin1")).join("")

describe("what a backup holds", () => {
  test("it holds secrets or not", async () => {
    const { r } = await newRoot(tempDir())
    const full = await create(r, false)
    let body = joined(await read(full.output))
    // This proves the scan can find them, so the next one means something.
    for (const s of ALL_SECRETS) expect([s, body.includes(s)]).toEqual([s, true])
    expect(full.manifest.secrets).toBe("included")
    expect(full.warning).toContain("not encrypted")
    expect(full.warning).toContain("Hugging Face token")

    const bare = await create(r, true)
    body = joined(await read(bare.output))
    for (const s of ALL_SECRETS) expect([s, body.includes(s)]).toEqual([s, false])
    expect(bare.manifest.secrets).toBe("excluded")
    expect(bare.manifest.secretNames.length).toBe(0)
    expect(bare.warning).toContain("not encrypted")
    expect(bare.warning).toContain("not anonymised")
    const names = new Map(bare.manifest.secretsRemoved.map((s) => [s.name, s.restore]))
    for (const [name, command] of [
      ["Hugging Face token", "configure --hf-token"],
      ["OTLP headers", "configure --otel-headers"],
      ["OIDC client secret (google)", "access oidc add --id=google"],
      ["SMTP password", "access email configure"],
      [
        "download credential (vendor)",
        "auth-profiles add --id=vendor --origin=https://vendor.example.com --header-env=X-Api-Key="
      ]
    ] as const) {
      expect(names.get(name) ?? "").toContain(command)
    }
    // The public registration has no secret, so it stays.
    const files = new Map((await read(bare.output)).map((e) => [e.header.name, Buffer.from(e.body).toString()]))
    const access = files.get(backup.FILES_PREFIX + "ui-access.json") ?? ""
    expect(access).toContain(`"public"`)
    expect(access).not.toContain(`"google"`)
    for (const gone of ["email-delivery.json", "credentials/auth-profiles.json"]) {
      expect(files.has(backup.FILES_PREFIX + gone)).toBe(false)
    }
  })

  test("a restore without secrets passes every check", async () => {
    const { r } = await newRoot(tempDir())
    let res = await create(r, true)
    let target = join(tempDir(), "new")
    const { report } = await restore(res.output, target, false)
    expect(report.manifest.secretsRemoved.length).toBeGreaterThan(0)
    await ok(openRoot(target))
    // With only secret-bearing registrations, the file goes whole, and the root still opens.
    const { r: r2 } = await newRoot(tempDir())
    write(
      join(r2.dir, "ui-access.json"),
      `{"provider":{"kind":"direct","registrations":[{"kind":"oidc","id":"google","name":"G","issuer":"https://a.example.com","clientId":"c","clientAuthentication":{"kind":"client-secret-basic","clientSecret":"${SECRET_OIDC}"}}]},"origin":"https://l.example.com","permissions":[]}`
    )
    res = await create(r2, true)
    target = join(tempDir(), "new")
    await restore(res.output, target, false)
    expect(fs.existsSync(join(target, "ui-access.json"))).toBe(false)
  })

  test("it never holds what stays behind", async () => {
    const { r } = await newRoot(tempDir())
    write(join(r.dir, ".before-restore-20260101-000000", "ui-access.json"), "PLANTED_OLD")
    const res = await create(r, false)
    const body = joined(await read(res.output))
    for (const s of [
      "PLANTED_REPLY",
      "PLANTED_LOG",
      "PLANTED_MODEL",
      "PLANTED_CSRF",
      "PLANTED_SERVICE",
      "PLANTED_OLD",
      "PLANTED_SESSION",
      "PLANTED_LINK",
      "PLANTED_MEASURE"
    ]) {
      expect([s, body.includes(s)]).toEqual([s, false])
    }
    // And it holds no path of this computer, which would say whose it is.
    expect(body.includes(r.dir)).toBe(false)
    const listed = new Map(res.manifest.notIncluded.map((n) => [n.what, n]))
    for (const want of ["models/", "runs/", "logs/", "runtime/", "service/", ".before-restore-20260101-000000"]) {
      expect([want, listed.get(want)?.why ?? ""]).not.toEqual([want, ""])
    }
    expect(listed.get("models/")?.bytes ?? 0).toBeGreaterThan(0)
  })

  // Removing rows frees pages, and a freed page keeps its bytes until something reuses it. The second
  // VACUUM INTO is what stops a backup carrying what it was meant to leave out.
  test("it leaves no free pages", async () => {
    const { r } = await newRoot(tempDir())
    await withStore(r.db, (st) =>
      Effect.gen(function* () {
        for (let i = 0; i < 5000; i++) {
          yield* st.sql.unsafe(
            `INSERT INTO local_sessions (id, token_hash, created_at, last_seen_at, idle_expires_at, absolute_expires_at) VALUES (?, ?, 1, 1, 1, 1)`,
            [`row-${i}`, `PLANTED_FREE_PAGE_${i}_${"x".repeat(200)}`]
          )
        }
      })
    )
    const res = await create(r, true)
    let seen = false
    for (const e of await read(res.output)) {
      if (e.header.name !== backup.FILES_PREFIX + "local-base.db") continue
      seen = true
      expect(Buffer.from(e.body).includes("PLANTED_FREE_PAGE_")).toBe(false)
      const p = join(tempDir(), "copy")
      fs.writeFileSync(p, e.body, { mode: 0o600 })
      const db = new Database(p, { readonly: true })
      const row = db.query("PRAGMA freelist_count").values()[0]
      db.close()
      expect(row?.[0]).toBe(0)
    }
    expect(seen).toBe(true)
  })

  // The first run on a real root found a file backup kept and restore refused, so a backup that could never
  // be restored. This holds every kind of thing a real root holds, by the list from that run.
  test("a real root round trips", async () => {
    const { r, secret } = await newRoot(tempDir())
    const catalogDir = join(r.dir, "catalog.d")
    // A patch of a built-in entry is a real catalog.d file, and isn't a whole entry.
    const cat = await ok(loadCatalog(""))
    const builtin = cat.models[0]?.modelId ?? ""
    write(join(catalogDir, builtin + ".json"), `{"modelId":"${builtin}","notes":"My note."}`)
    // Entries the gateway reads past, and things nothing reads.
    write(join(catalogDir, "broken.json"), `{not json`)
    write(join(catalogDir, "incomplete.json"), `{"modelId":"nothing-else-here"}`)
    write(join(catalogDir, "notes.txt"), "mine")
    write(join(catalogDir, ".DS_Store"), "x")
    write(join(catalogDir, "half.json.123.tmp"), "x")
    write(join(r.dir, "backends.d", "broken.json"), `{"schema":"nope"}`)
    write(
      join(r.dir, "backends.d", "wrong-name.json"),
      `{"schema":"localbase.backend/v1","id":"another","name":"A","engine":"e","adapter":"process-openai/v1","tasks":["chat"],"capabilities":[],"formats":["gguf"],"architectures":{},"platforms":[{"os":"linux","arch":"arm64","accelerator":"cpu"}],"launch":{"command":"/bin/sh","args":["{port}"],"memory":{"weightsFactor":1,"overheadGb":0,"assumption":"none"}}}`
    )
    write(join(r.dir, "backends.d", "README"), "mine")
    write(join(r.dir, "voices", "stray.txt"), "mine")
    write(join(r.dir, "catalog-feed.json"), `{"url":"https://feed.example.com"}`)
    write(join(r.dir, "cache", "x"), "x")
    write(join(r.dir, "bin", "runtimes", "llama-server"), "x")
    write(join(r.dir, "logs", "service-stderr.log"), "x")

    // A dry run gives the answer a real run gives.
    await ok(backup.create({ root: r, dryRun: true, output: join(tempDir(), "b" + backup.EXTENSION) }))
    const res = await create(r, false)
    const left = new Map(res.manifest.notIncluded.map((n) => [n.what, n]))
    for (const what of [
      "catalog.d/broken.json",
      "catalog.d/incomplete.json",
      "backends.d/broken.json",
      "backends.d/wrong-name.json"
    ]) {
      expect([what, left.get(what)?.why ?? ""]).toEqual([what, expect.stringContaining("ignores it")])
    }
    for (const what of ["catalog.d/notes.txt", "catalog.d/.DS_Store", "backends.d/README", "voices/stray.txt"]) {
      expect([what, left.get(what)?.unknown]).toEqual([what, true])
    }
    expect(left.get("catalog.d/half.json.123.tmp")?.why ?? "").not.toBe("")
    const held = new Set(res.manifest.files.map((f) => f.path))
    for (const want of [
      "catalog.d/.former-built-ins",
      "catalog.d/my-model.json",
      `catalog.d/${builtin}.json`,
      "backends.d/custom.json",
      `voices/${VOICE_ID}.wav`,
      "ui-access.json",
      "email-delivery.json",
      "credentials/auth-profiles.json",
      "local-base.db"
    ]) {
      expect([want, held.has(want)]).toEqual([want, true])
    }

    const target = join(tempDir(), "restored")
    await restore(res.output, target, false)
    expect(fs.readFileSync(join(target, "catalog.d", ".former-built-ins"), "utf8")).toBe(
      "an-old-model\nanother-old-model\n"
    )
    await ok(openRoot(target))
    const restored = await ok(loadCatalog(join(target, "catalog.d")))
    expect(restored.diagnostics).toEqual([])
    expect(restored.byId(builtin)?.notes ?? "").toContain("My note.")
    const k = await withStore(join(target, "local-base.db"), (st) => st.resolveAPIKey(secret))
    expect(k).toBeDefined()
  })

  // Whatever else goes wrong, a backup its own restore would refuse is never kept or reported.
  test("it refuses what it could not restore", async () => {
    const { r } = await newRoot(tempDir())
    // The database names a recording the root no longer has.
    fs.rmSync(voices.path(r.dir, VOICE_ID) ?? "")
    const places = tempDir()
    const before = tree(dirname(r.dir), basename(r.dir))
    for (const dryRun of [false, true]) {
      const out = join(places, "b" + backup.EXTENSION)
      const err = await fail(backup.create({ root: r, output: out, dryRun }))
      expect(text(err)).toContain("would not restore")
      expect(text(err)).toContain(VOICE_ID)
      expect(fs.existsSync(out)).toBe(false)
      expect(fs.readdirSync(places)).toEqual([])
      expect(tree(dirname(r.dir), basename(r.dir))).toBe(before)
    }
  })
})

describe("working directories and modes", () => {
  // A killed run can't clean up. What it left is named by doctor, and removed by the next run.
  test("abandoned working directories", async () => {
    const parent = tempDir()
    const { r } = await newRoot(parent)
    const dead = Bun.spawnSync(["true"])
    const gone = dead.pid
    const left = join(parent, `${TEMPORARY_PREFIX}backup-${gone}-123`)
    write(join(left, "content", "ui-access.json"), SECRET_OIDC)
    const stillWorking = join(parent, `${TEMPORARY_PREFIX}backup-${process.pid}-456`)
    write(join(stillWorking, "x"), "x")
    const mine = join(parent, TEMPORARY_PREFIX + "something-else")
    write(join(mine, "x"), "x")
    expect(abandoned(r.dir)).toEqual([left])
    expect(fs.existsSync(left)).toBe(true)
    const res = await ok(backup.create({ root: r, dryRun: true, output: join(tempDir(), "b" + backup.EXTENSION) }))
    expect(res.cautions.join(" ")).toContain(left)
    expect(fs.existsSync(left)).toBe(false)
    for (const kept of [stillWorking, mine]) expect([kept, fs.existsSync(kept)]).toEqual([kept, true])
  })

  test("working directories are private", async () => {
    const was = process.umask(0)
    try {
      const path = await ok(newTemporary(tempDir(), "backup"))
      expect(fs.statSync(path).mode & 0o777).toBe(0o700)
      expect(TEMPORARY_RE.test(basename(path))).toBe(true)
    } finally {
      process.umask(was)
    }
  })

  test("a backup lists what it does not know", async () => {
    const { r } = await newRoot(tempDir())
    write(join(r.dir, "something-new", "file"), "x")
    write(join(r.dir, "credentials", "another.json"), "{}")
    const res = await ok(backup.create({ root: r, dryRun: true, output: join(tempDir(), "b" + backup.EXTENSION) }))
    const unknown = new Set(res.manifest.notIncluded.filter((n) => n.unknown).map((n) => n.what))
    expect([unknown.has("something-new"), unknown.has("credentials/another.json")]).toEqual([true, true])
  })

  for (const mask of [0, 0o077]) {
    test(`a backup's modes, umask ${mask.toString(8)}`, async () => {
      const was = process.umask(mask)
      try {
        const { r } = await newRoot(tempDir())
        const res = await ok(backup.create({ root: r, now: new Date(1_800_000_000_000) }))
        expect(fs.statSync(res.output).mode & 0o777).toBe(0o600)
        expect(dirname(res.output)).toBe(backup.defaultDir(r.dir))
        expect(fs.statSync(dirname(res.output)).mode & 0o777).toBe(0o700)
        expect(fs.readdirSync(dirname(res.output)).length).toBe(1)
      } finally {
        process.umask(was)
      }
    })
  }
})
