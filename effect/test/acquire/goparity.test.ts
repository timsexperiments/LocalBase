// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Cases where Node's or JavaScript's own behaviour differs from the Go standard library the Go build
 * leans on (mime.ParseMediaType, url.URL.String, strings.ToLower, regexp, os.RemoveAll, *os.LinkError).
 * Every expected value was taken from Go 1.26.
 */
import { afterAll, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { renameErrorText } from "../../src/acquire/fetch.ts"
import { pruneStaging, removeStaging, STAGING_MAX_AGE_MS } from "../../src/acquire/limits.ts"
import { plan, stagingDir } from "../../src/acquire/plan.ts"
import { redactUrl } from "../../src/acquire/profiles.ts"
import { resolve } from "../../src/acquire/resolve.ts"
import { deriveId, dispositionFilename, refused, SHARD_RE } from "../../src/acquire/resolveText.ts"
import { FileSystemError } from "../../src/safefile/safefile.ts"
import { writeGGUF } from "../models/helpers.ts"

// Not ./helpers.ts: loading it from this file too left acquire.test.ts without the afterEach that
// restores the environment when the files ran together.
const dirs: Array<string> = []
afterAll(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const tempDir = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-acquire-")))
  dirs.push(d)
  return d
}

test.each([
  // filename* and continuations override a plain filename, so the advertised name is what gets judged.
  [`attachment; filename="model.gguf"; filename*=UTF-8''evil.py`, "evil.py"],
  ["attachment; filename=x.gguf; filename*0=y; filename*1=.py", "y.py"],
  ["filename=x.gguf; filename*0=y; filename*1=.py", ""],
  ["attachment; filename=a.gguf; filename=a.gguf", "a.gguf"],
  ["attachment; filename=a.gguf; filename=b.gguf", ""],
  ["attachment; filename*1=b.gguf", ""],
  ["attachment; filename*0=a; filename*2=c", "a"],
  ["attachment; filename*0*=UTF-8''a%20b; filename*1*=%41; filename*2=c.gguf", "a bAc.gguf"],
  ["attachment; filename*0*=ISO-8859-1''x; filename*1=y", "y"],
  ["attachment; filename*=UTF-8''bad%zz; filename=ok.gguf", "ok.gguf"],
  ["attachment; filename*=utf-8'en'it's.gguf", "it's.gguf"],
  [`attachment; filename="a\\b.gguf"`, "a\\b.gguf"],
  [`attachment; filename="a\\"b.gguf"`, 'a"b.gguf'],
  ['attachment;filename="a\nb"', ""],
  ['attachment; filename="unterminated', ""],
  ["attachment\t;\tfilename\t=\tx.gguf", "x.gguf"],
  ["attachment; filename=x;  ", "x"],
  ["attachment; filename=x; ;", ""],
  ["İnline; filename=z.gguf", "z.gguf"],
  ["inline/x; filename={a}.gguf", "{a}.gguf"],
  ["attachment; filename=a\u007fb", ""],
  ["attachment; FILENAME=Up.gguf", "Up.gguf"],
  ["bad type; filename=a", ""],
  ["", ""]
])("Content-Disposition %j names %j", (header, want) => {
  expect(dispositionFilename(header)).toBe(want)
})

test.each([
  ["https://x/a b?q=1", "https://x/a%20b?q=REDACTED"],
  ["https://x/é", "https://x/%C3%A9"],
  ["https://x/?", "https://x/?"],
  ["https://x/a?", "https://x/a?"],
  ["https://x/a%2Fb?b=1&a=2&a=3", "https://x/a%2Fb?a=REDACTED&b=REDACTED"],
  ["https://x/a%2fb%20c d", "https://x/a/b%20c%20d"],
  ["https://x/a%e9", "https://x/a%e9"],
  ["https:/x/y", "https:/x/y"],
  ["https:///x", "https:///x"],
  ["https://x", "https://x"],
  ["https://x/a?;x=1", "https://x/a"],
  ["https://x/a?%zz=1&b=2", "https://x/a?b=REDACTED"],
  ["https://[::1%25en0]:8/a", "https://[::1%25en0]:8/a"],
  ["https://ÿ.com/x", "https://%C3%BF.com/x"],
  ["http:foo?x=1", "http:foo?x=REDACTED"],
  ["rel/a b?x=1", "rel/a%20b?x=REDACTED"],
  ["http://x/a%20b%zz", "[unparseable URL]"]
])("RedactURL(%j) is %j", (raw, want) => {
  expect(redactUrl(raw)).toBe(want)
})

test("names lowercase as strings.ToLower does", () => {
  expect(deriveId("İmage.gguf")).toBe("image")
  expect(refused("x.PİCKLE")).toBe(true)
})

test("a shard name's prefix holds no newline", () => {
  expect(SHARD_RE.test("a\nb-00001-of-00002.gguf")).toBe(false)
  expect(SHARD_RE.test("a\rb-00001-of-00002.gguf")).toBe(true)
})

test("a local file's name loses its extension as filepath.Ext reads it", async () => {
  const dir = tempDir()
  writeGGUF(join(dir, ".hidden"), { "general.architecture": "qwen3" }, 2048)
  const p = await Effect.runPromise(
    resolve(tempDir(), { source: join(dir, ".hidden"), allowLocal: true, task: "chat" })
  )
  expect(p.name).toBe("")
  expect(p.id).toBe("hidden")
})

test("a failed rename reads as Go's *os.LinkError", () => {
  const e = Object.assign(new Error("ENOTEMPTY: directory not empty, rename 'a' -> 'b'"), { code: "ENOTEMPTY" })
  expect(renameErrorText("a", "b", e)).toBe("rename a b: directory not empty")
  const denied = Object.assign(new Error("EACCES: permission denied, rename 'a' -> 'b'"), { code: "EACCES" })
  expect(renameErrorText("a", "b", denied)).toBe("rename a b: permission denied")
})

// os.RemoveAll's error is ignored by PruneStaging and returned by RemoveStaging.
test.skipIf(process.getuid?.() === 0)("staging that can't be removed", async () => {
  const root = tempDir()
  const p = plan({ id: "m" })
  const stuck = join(stagingDir(root, p), "locked")
  fs.mkdirSync(stuck, { recursive: true })
  fs.writeFileSync(join(stuck, "f"), "x")
  fs.chmodSync(stuck, 0o500)
  try {
    const then = new Date(Date.now() - STAGING_MAX_AGE_MS - 60 * 60 * 1000)
    fs.utimesSync(join(stuck, "f"), then, then)
    fs.utimesSync(stuck, then, then)
    fs.utimesSync(stagingDir(root, p), then, then)
    await Effect.runPromise(pruneStaging(root, ""))
    expect(fs.existsSync(stuck)).toBe(true)
    expect(await Effect.runPromise(Effect.flip(removeStaging(root, p)))).toBeInstanceOf(FileSystemError)
  } finally {
    fs.chmodSync(stuck, 0o700)
  }
})
