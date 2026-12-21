// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Putting back what a backup left out, refusals' text, and placing the file (putback_test.go, refuse_test.go, place_test.go). */
import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import * as backup from "../../src/backup/backup.ts"
import { stage } from "../../src/backup/backup.ts"
import { refuse } from "../../src/backup/errors.ts"
import type { Options } from "../../src/backup/options.ts"
import { KIND_DOWNLOAD, KIND_GITHUB, KIND_OIDC, option, putBack, shellArg } from "../../src/backup/putback.ts"
import { removedSecret } from "../../src/backup/secrets.ts"
import { fullSync } from "../../src/safefile/safefile.ts"
import {
  cleanUpAfterAll,
  create,
  fail,
  manifestOf,
  newRoot,
  ok,
  pack,
  read,
  setManifest,
  tempDir,
  text
} from "./helpers.ts"

cleanUpAfterAll()

/** stageFile stages a file over a new root and says what the report would. */
const stageFile = async (file: string) => {
  const s = await ok(stage(file, join(tempDir(), "new"), false))
  s.discard()
  return s.report
}

describe("what goes back", () => {
  // A file's own list of its secrets is what it says, not what it holds. The report reads what it holds.
  test("the report says what secrets the file holds", async () => {
    const { r } = await newRoot(tempDir())
    const full = await create(r, false)
    expect(full.manifest.secretNames.length).toBeGreaterThan(0)
    const entries = await read(full.output)
    setManifest(entries, { ...manifestOf(entries), secretNames: [] })
    fs.rmSync(full.output)
    pack(full.output, entries)
    const rep = await stageFile(full.output)
    expect(rep.secrets).toEqual(full.manifest.secretNames)
    expect(rep.secretsUnlisted).toEqual([...full.manifest.secretNames])
  })

  // A file that tells the truth has nothing left off its list.
  test("a file that lists its secrets has nothing unlisted", async () => {
    const { r } = await newRoot(tempDir())
    const rep = await stageFile((await create(r, false)).output)
    expect(rep.secrets.length).toBeGreaterThan(0)
    expect(rep.secretsUnlisted).toEqual([])
  })

  // Nothing a file says is printed as a command. Each one is built here, and comes out the same as the
  // command the backup printed.
  test("a command in the file is never used", async () => {
    const { r } = await newRoot(tempDir())
    const bare = await create(r, true)
    expect(bare.manifest.secretsRemoved.length).toBeGreaterThanOrEqual(4)
    const backupSaid = new Map(bare.manifest.secretsRemoved.map((s) => [s.name, s.restore]))
    const entries = await read(bare.output)
    const m = manifestOf(entries)
    setManifest(entries, { ...m, secretsRemoved: m.secretsRemoved.map((s) => ({ ...s, restore: "rm -rf ~" })) })
    fs.rmSync(bare.output)
    pack(bare.output, entries)
    const rep = await stageFile(bare.output)
    expect(rep.putBack.length).toBe(backupSaid.size)
    for (const s of rep.manifest.secretsRemoved) expect(s.restore).toBe("")
    for (const p of rep.putBack) {
      expect(p.command).not.toContain("rm -rf")
      expect(p.command).not.toBe("")
      expect([p.name, p.command]).toEqual([p.name, backupSaid.get(p.name) ?? ""])
    }
  })

  // A field that doesn't pass the rule of the command it goes into gets no command at all, and neither does
  // a kind this version doesn't know, or a file from before these fields.
  test("a field that can't be checked is put back by hand", () => {
    const good = removedSecret({
      kind: KIND_OIDC,
      id: "google",
      label: "Google",
      issuer: "https://accounts.google.com",
      clientId: "abc.apps.example.com"
    })
    for (const [name, r] of Object.entries({
      "a space in an id": removedSecret({ kind: KIND_GITHUB, id: "git hub" }),
      "a line break in an id": removedSecret({ kind: KIND_GITHUB, id: "a\nb" }),
      "an escape in a name": { ...good, label: "x\x1b[2Jy" },
      "an issuer over http": { ...good, issuer: "http://localhost:8080" },
      "an issuer with credentials": { ...good, issuer: "https://a:b@accounts.google.com" },
      "a space in a client id": { ...good, clientId: "a b" },
      "an origin over http": removedSecret({
        kind: KIND_DOWNLOAD,
        id: "vendor",
        origins: ["http://vendor.example.com"],
        headers: ["X-Api-Key"]
      }),
      "an origin with a path": removedSecret({
        kind: KIND_DOWNLOAD,
        id: "vendor",
        origins: ["https://vendor.example.com/x"],
        headers: ["X-Api-Key"]
      }),
      "a space in a header name": removedSecret({
        kind: KIND_DOWNLOAD,
        id: "vendor",
        origins: ["https://vendor.example.com"],
        headers: ["X Key"]
      }),
      "an unknown kind": removedSecret({ kind: "unknown", name: "something", restore: "rm -rf ~" }),
      "a file from before the kind": removedSecret({
        name: "OIDC client secret (google)",
        restore: "local-base access oidc add --id google"
      })
    })) {
      expect([name, putBack(r).command]).toEqual([name, ""])
    }
    const p = putBack(good)
    expect(p.command).not.toBe("")
    expect(p.name).toBe("OIDC client secret (google)")
  })

  // What can be quoted for a shell is, and a value the command takes as it is stays readable.
  test("a value is quoted for a shell only when it needs it", () => {
    for (const [input, want] of Object.entries({
      google: "google",
      "https://accounts.google.com": "https://accounts.google.com",
      "Acme SSO": "'Acme SSO'",
      "it's": `'it'\\''s'`,
      "$(rm -rf ~)": "'$(rm -rf ~)'",
      "": "''"
    })) {
      expect([input, shellArg(input)]).toEqual([input, want])
    }
  })

  test("a name from a file is bounded", () => {
    expect(putBack(removedSecret({ kind: "unknown", name: "x".repeat(5000) })).name.length).toBeLessThanOrEqual(200)
  })

  // What a shell makes of a printed option is exactly the value, in sh and, where it's installed, in zsh,
  // which is macOS's default and expands a word that starts with =.
  test("a shell gets back exactly the value", () => {
    const values = [
      "google",
      "Acme SSO",
      "it's",
      "$HOME",
      "`id`",
      "$(id)",
      "a|b",
      "a&b",
      "a;b",
      "-x",
      "--name",
      "=foo",
      "back\\slash",
      "~",
      "#x",
      "*",
      "!x",
      "x^y",
      "",
      "https://accounts.google.com",
      "X-Api-Key"
    ]
    for (const shell of ["/bin/sh", "zsh"]) {
      const path = Bun.which(shell)
      if (path === null) continue // not installed
      for (const v of values) {
        const out = Bun.spawnSync([path, "-c", "printf %s " + option("name", v)], { env: { PATH: "/usr/bin:/bin" } })
        expect([shell, v, out.stdout.toString()]).toEqual([shell, v, "--name=" + v])
      }
    }
  })
})

// A refusal can quote what's in the file, so it's as careful as the report.
test("a refusal shows control characters as escapes", () => {
  for (const [name, err] of Object.entries({
    "a string": refuse("The file names %s.", "x\x1b[2K\ny"),
    "an error": refuse("It isn't valid: %v", new Error("x\x1b[2K\ny"))
  })) {
    const got = err.message
    expect([name, got.includes("\x1b") || got.includes("\n")]).toEqual([name, false])
    expect(got).toContain(`x\\x1b[2K\\ny`)
  }
  // The text written here is left as it is.
  expect(refuse("One line.\nAnother: %d.", 3).message).toBe("One line.\nAnother: 3.")
})

describe("placing a backup", () => {
  const fixture = () => {
    const d = tempDir()
    const archive = join(d, "stage", "archive")
    fs.mkdirSync(dirname(archive), { mode: 0o700 })
    fs.writeFileSync(archive, "the archive's bytes", { mode: 0o600 })
    const out = join(d, "out", "b" + backup.EXTENSION)
    fs.mkdirSync(dirname(out), { mode: 0o700 })
    return { archive, out }
  }
  // noLinks is a file system that can't link, so placeFile takes its copying path.
  const noLinks = (): Options => ({
    link: () => {
      throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" })
    }
  })

  // Where links can't be made, a chmod that fails is a backup that wasn't written: it says so, and leaves no
  // empty file at the name.
  test("a placed backup is never an empty file", async () => {
    const { archive, out } = fixture()
    const o: Options = {
      ...noLinks(),
      chmod: () => {
        throw new Error("planted chmod failure")
      }
    }
    expect(text(await fail(backup.placeFile(archive, out, o)))).toContain("planted chmod failure")
    expect(fs.existsSync(out)).toBe(false)
  })

  // The copying path still writes the whole archive, private.
  test("a placed backup is copied where links can't be made", async () => {
    const { archive, out } = fixture()
    await ok(backup.placeFile(archive, out, noLinks()))
    expect(fs.readFileSync(out, "utf8")).toBe("the archive's bytes")
    expect(fs.statSync(out).mode & 0o777).toBe(0o600)
  })

  // A placed backup's name is synced into its directory, linked or copied.
  test("a placed backup's name is synced", async () => {
    for (const links of [true, false]) {
      const { archive, out } = fixture()
      const synced: Array<string> = []
      const o: Options = {
        ...(links ? {} : noLinks()),
        dirSync: (dir, fd) => {
          synced.push(dir)
          fullSync(fd)
        }
      }
      await ok(backup.placeFile(archive, out, o))
      expect([links, synced.includes(dirname(out))]).toEqual([links, true])
    }
  })
})
