// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a backup holds and leaves out, and the file it makes. */
import { Database } from "bun:sqlite"
import { describe, expect, setDefaultTimeout, test } from "bun:test"
import * as fs from "node:fs"
import { basename, dirname, join } from "node:path"
import * as backup from "../../src/backup/backup.ts"
import { abandoned, newTemporary, TEMPORARY_PREFIX, TEMPORARY_RE } from "../../src/backup/layout.ts"
import type { Options } from "../../src/backup/options.ts"
import { load as loadCatalog } from "../../src/catalog/catalog.ts"
import { open as openRoot } from "../../src/root/root.ts"
import { fullSync } from "../../src/safefile/safefile.ts"
import * as voices from "../../src/voices/voices.ts"
import {
  ALL_SECRETS,
  backedUpRoot,
  cleanUpAfterAll,
  create,
  databaseIn,
  fail,
  newRoot,
  NOW,
  ok,
  onRootDB,
  read,
  SECRET_OIDC,
  tempDir,
  text,
  tree,
  VOICE_ID,
  withUmask,
  works,
  write
} from "./helpers.ts"
import { HEAVY_WORK_MS } from "../timeouts.ts"

setDefaultTimeout(HEAVY_WORK_MS)

cleanUpAfterAll()

const joined = async (file: string) => (await read(file)).map((e) => Buffer.from(e.body).toString("latin1")).join("")
const somewhere = () => join(tempDir(), "b" + backup.EXTENSION)
const restoreAt = async (file: string) => {
  const target = join(tempDir(), "restored")
  await ok((await ok(backup.stage(file, target, false))).commit())
  await ok(openRoot(target))
  return target
}

describe("a backup holds", () => {
  test("a root's secrets, and says so", async () => {
    const { res } = await backedUpRoot()
    const body = await joined(res.output)
    for (const secret of ALL_SECRETS) expect(body).toContain(secret)
    expect(res.manifest.secrets).toBe("included")
    expect(res.warning).toMatch(/not encrypted.*Hugging Face token/s)
  })

  test("no secret when told not to, and how to put each back", async () => {
    const { r } = await newRoot()
    const bare = await create(r, true)
    const body = await joined(bare.output)
    for (const secret of ALL_SECRETS) expect(body).not.toContain(secret)
    expect(bare.manifest).toMatchObject({ secrets: "excluded", secretNames: [] })
    expect(bare.warning).toMatch(/not encrypted.*not anonymised/s)
    const removed = Object.fromEntries(bare.manifest.secretsRemoved.map((s) => [s.name, s.restore]))
    expect(removed).toMatchObject({
      "Hugging Face token": expect.stringContaining("configure --hf-token"),
      "OTLP headers": expect.stringContaining("configure --otel-headers"),
      "OIDC client secret (google)": expect.stringContaining("access oidc add --id=google"),
      "SMTP password": expect.stringContaining("access email configure"),
      "download credential (vendor)": expect.stringContaining(
        "auth-profiles add --id=vendor --origin=https://vendor.example.com --header-env=X-Api-Key="
      )
    })
    const target = await restoreAt(bare.output)
    const access = fs.readFileSync(join(target, "ui-access.json"), "utf8")
    expect([access.includes(`"public"`), access.includes(`"google"`)]).toEqual([true, false])
    for (const gone of ["email-delivery.json", "credentials/auth-profiles.json"]) {
      expect(fs.existsSync(join(target, gone))).toBe(false)
    }
  })

  test("no sign-in file when every way in it has a secret, and still restores", async () => {
    const { r } = await newRoot()
    write(
      join(r.dir, "ui-access.json"),
      `{"provider":{"kind":"direct","registrations":[{"kind":"oidc","id":"google","name":"G","issuer":"https://a.example.com","clientId":"c","clientAuthentication":{"kind":"client-secret-basic","clientSecret":"${SECRET_OIDC}"}}]},"origin":"https://l.example.com","permissions":[]}`
    )
    const target = await restoreAt((await create(r, true)).output)
    expect(fs.existsSync(join(target, "ui-access.json"))).toBe(false)
  })

  test("nothing that stays behind, no path of this computer, and nothing in freed pages", async () => {
    const { r } = await newRoot()
    write(join(r.dir, ".before-restore-20260101-000000", "ui-access.json"), "PLANTED_OLD")
    const planted = "PLANTED_FREE_PAGE_" + "x".repeat(200)
    await onRootDB(
      r.db,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
       INSERT INTO local_sessions (id, token_hash, created_at, last_seen_at, idle_expires_at, absolute_expires_at)
       SELECT 'row-' || i, '${planted}' || i, 1, 1, 1, 1 FROM n`
    )
    const res = await create(r, false)
    const body = await joined(res.output)
    expect(body).not.toMatch(/PLANTED_(REPLY|LOG|MODEL|CSRF|SERVICE|OLD|SESSION|LINK|MEASURE|UPDATE|FREE_PAGE_)/)
    expect(body).not.toContain(r.dir)
    const db = new Database(await databaseIn(res.output), { readonly: true })
    expect(db.query("PRAGMA freelist_count").values()).toEqual([[0]])
    db.close()
    const left = new Map(res.manifest.notIncluded.map((n) => [n.what, n]))
    for (const what of ["models/", "runs/", "logs/", "runtime/", "service/", ".before-restore-20260101-000000"]) {
      expect([what, left.get(what)?.why ?? ""]).not.toEqual([what, ""])
    }
    expect(left.get("models/")?.bytes ?? 0).toBeGreaterThan(0)
  })

  // The first run on a real root made a backup its own restore refused.
  test("only what its own restore takes, whatever a real root has gathered", async () => {
    const { r, secret } = await newRoot()
    const builtin = (await ok(loadCatalog(""))).models[0]?.modelId ?? ""
    const patch = `catalog.d/${builtin}.json`
    const ignored = {
      "catalog.d/broken.json": "{not json",
      "catalog.d/incomplete.json": `{"modelId":"nothing-else-here"}`,
      "backends.d/broken.json": `{"schema":"nope"}`,
      "backends.d/wrong-name.json": fs.readFileSync(join(r.dir, "backends.d/custom.json"), "utf8")
    }
    const unknown = [
      "catalog.d/notes.txt",
      "catalog.d/.DS_Store",
      "backends.d/README",
      "voices/stray.txt",
      "credentials/another.json"
    ]
    for (const [name, body] of Object.entries({
      ...ignored,
      ...Object.fromEntries(unknown.map((name) => [name, "mine"])),
      [patch]: `{"modelId":"${builtin}","notes":"My note."}`,
      "something-new/file": "x",
      "catalog.d/half.json.123.tmp": "x",
      "catalog-feed.json": `{"url":"https://feed.example.com"}`,
      "cache/x": "x",
      "bin/runtimes/llama-server": "x"
    })) {
      write(join(r.dir, name), body)
    }

    await ok(backup.create({ root: r, dryRun: true, output: somewhere() }))
    const { manifest, output } = await create(r, false)
    const left = new Map(manifest.notIncluded.map((n) => [n.what, n]))
    for (const what of Object.keys(ignored))
      expect([what, left.get(what)?.why]).toEqual([what, expect.stringContaining("ignores it")])
    for (const what of [...unknown, "something-new"]) expect([what, left.get(what)?.unknown]).toEqual([what, true])
    expect(left.get("catalog.d/half.json.123.tmp")?.why ?? "").not.toBe("")
    expect(manifest.files.map((f) => f.path)).toEqual(
      expect.arrayContaining([
        "catalog.d/my-model.json",
        patch,
        "backends.d/custom.json",
        `voices/${VOICE_ID}.wav`,
        "ui-access.json",
        "email-delivery.json",
        "credentials/auth-profiles.json",
        "local-base.db"
      ])
    )

    const target = await restoreAt(output)
    const catalog = await ok(loadCatalog(join(target, "catalog.d")))
    expect(catalog.diagnostics).toEqual([])
    expect(catalog.byId(builtin)?.notes).toContain("My note.")
    expect(await works(join(target, "local-base.db"), secret)).toBe(true)
  })

  test.each([true, false])("nothing at all when it would not restore, dry run %p", async (dryRun) => {
    const { r } = await newRoot()
    fs.rmSync(voices.path(r.dir, VOICE_ID) ?? "")
    const before = tree(dirname(r.dir), basename(r.dir))
    const output = somewhere()
    const why = text(await fail(backup.create({ root: r, output, dryRun })))
    expect(why).toContain("would not restore")
    expect(why).toContain(VOICE_ID)
    expect(fs.readdirSync(dirname(output))).toEqual([])
    expect(tree(dirname(r.dir), basename(r.dir))).toBe(before)
  })
})

describe("the files a backup makes", () => {
  test("a killed run's working directory is named, and removed by the next run", async () => {
    const parent = tempDir()
    const { r } = await newRoot(parent)
    const dir = (name: string) => {
      write(join(parent, TEMPORARY_PREFIX + name, "x"), SECRET_OIDC)
      return join(parent, TEMPORARY_PREFIX + name)
    }
    const left = dir(`backup-${Bun.spawnSync(["true"]).pid}-123`)
    const others = [dir(`backup-${process.pid}-456`), dir("something-else")]
    expect(abandoned(r.dir)).toEqual([left])
    const res = await ok(backup.create({ root: r, dryRun: true, output: somewhere() }))
    expect(res.cautions.join(" ")).toContain(left)
    expect([left, ...others].map((d) => fs.existsSync(d))).toEqual([false, true, true])
  })

  test.each([0, 0o077])("are private under umask %o", (mask) =>
    withUmask(mask, async () => {
      const working = await ok(newTemporary(tempDir(), "backup"))
      expect(TEMPORARY_RE.test(basename(working))).toBe(true)
      const { r } = await newRoot()
      const { output } = await ok(backup.create({ root: r, now: NOW }))
      expect(dirname(output)).toBe(backup.defaultDir(r.dir))
      expect(fs.readdirSync(dirname(output))).toEqual([basename(output)])
      const mode = (path: string) => fs.statSync(path).mode & 0o777
      expect([working, dirname(output), output].map(mode)).toEqual([0o700, 0o700, 0o600])
    })
  )

  const withoutLinks: Options = {
    link: () => {
      throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" })
    }
  }
  const placing = async (o: Options) => {
    const [archive, out] = [join(tempDir(), "archive"), somewhere()]
    write(archive, "the archive's bytes")
    const synced: Array<string> = []
    const dirSync = (dir: string, fd: number) => {
      synced.push(dir)
      fullSync(fd)
    }
    const placed = backup.placeFile(archive, out, { ...o, dirSync })
    return { out, placed, synced }
  }

  test.each([
    ["linked", {}],
    ["copied, where links can't be made", withoutLinks]
  ])("a finished backup is whole, private and synced by name: %s", async (_, o) => {
    const { out, placed, synced } = await placing(o)
    await ok(placed)
    expect(fs.readFileSync(out, "utf8")).toBe("the archive's bytes")
    expect(fs.statSync(out).mode & 0o777).toBe(0o600)
    expect(synced).toContain(dirname(out))
  })

  test("a backup that can't be made private is not left behind", async () => {
    const chmod = () => {
      throw new Error("planted chmod failure")
    }
    const { out, placed } = await placing({ ...withoutLinks, chmod })
    expect(text(await fail(placed))).toContain("planted chmod failure")
    expect(fs.existsSync(out)).toBe(false)
  })
})
