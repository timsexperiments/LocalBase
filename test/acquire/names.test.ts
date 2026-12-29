// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a source calls its files, and how its URL is shown. */
import { expect, test } from "bun:test"
import { join } from "node:path"
import { redactUrl } from "../../src/acquire/profiles.ts"
import { resolve } from "../../src/acquire/resolve.ts"
import { deriveId, dispositionFilename, refused, SHARD_RE } from "../../src/acquire/resolveText.ts"
import { run } from "../effects.ts"
import { writeGGUF } from "../gguf/builder.ts"
import { tempDir } from "../tempDirs.ts"
import { from } from "./helpers.ts"

test.each([
  // The name that wins is the one judged: filename* and continuations override a plain filename.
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
  [`attachment; filename="a\\"b.gguf"`, 'a"b.gguf'],
  ['attachment;filename="a\nb"', ""],
  ['attachment; filename="unterminated', ""],
  ["attachment\t;\tFILENAME\t=\tx.gguf", "x.gguf"],
  ["attachment; filename=x; ;", ""],
  ["attachment; filename=a\u007fb", ""],
  ["bad type; filename=a", ""],
  ["", ""]
])("Content-Disposition %j names %j", (header, want) => {
  expect(dispositionFilename(header)).toBe(want)
})

test.each([
  [
    "https://user:pw@cdn.example.com/a/b.gguf?X-Amz-Signature=abc&Expires=1#frag",
    "https://cdn.example.com/a/b.gguf?Expires=REDACTED&X-Amz-Signature=REDACTED"
  ],
  ["https://x/a b?q=1", "https://x/a%20b?q=REDACTED"],
  ["https://x/é", "https://x/%C3%A9"],
  ["https://x/a?", "https://x/a?"],
  ["https://x/a%2Fb?b=1&a=2&a=3", "https://x/a%2Fb?a=REDACTED&b=REDACTED"],
  ["https://x/a%2fb%20c d", "https://x/a/b%20c%20d"],
  ["https:/x/y", "https:/x/y"],
  ["https://x", "https://x"],
  ["https://x/a?;x=1", "https://x/a"],
  ["https://x/a?%zz=1&b=2", "https://x/a?b=REDACTED"],
  ["https://[::1%25en0]:8/a", "https://[::1%25en0]:8/a"],
  ["https://ÿ.com/x", "https://%C3%BF.com/x"],
  ["http:foo?x=1", "http:foo?x=REDACTED"],
  ["rel/a b?x=1", "rel/a%20b?x=REDACTED"],
  ["http://x/a%20b%zz", "[unparseable URL]"]
])("%j is shown as %j", (raw, want) => {
  expect(redactUrl(raw)).toBe(want)
})

test("names are compared in lower case, dotted capital I included, and a shard's holds no newline", () => {
  expect(deriveId("İmage.gguf")).toBe("image")
  // Cut after a dot, which can't end a name.
  expect(deriveId("a".repeat(99) + ".5-Q4_K_M.gguf")).toBe("a".repeat(99))
  expect(refused("x.PİCKLE")).toBe(true)
  expect(["x.hta", "x.LNK", "x.cmd"].every(refused)).toBe(true)
  expect(["model.bin", "onnx__MatMul_3321", "a.onnx_data", "merges.txt", "chat_template.jinja"].some(refused)).toBe(
    false
  )
  expect(SHARD_RE.test("a\nb-00001-of-00002.gguf")).toBe(false)
})

test("a dot file's whole name is its extension", async () => {
  const path = join(tempDir(), ".hidden")
  writeGGUF(path, { "general.architecture": "qwen3" }, 2048)
  const plan = await run(resolve(tempDir(), { ...from(path, { allowLocal: true }), id: "" }))
  expect([plan.name, plan.id]).toEqual(["", "hidden"])
})
