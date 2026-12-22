// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Installs against a fake source: verification, resuming, disk space, addresses, the token and symlinks. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { requiredBytes } from "../../src/catalog/download.ts"
import { model } from "../../src/install/install.ts"
import { isBlocked } from "../../src/netguard/netguard.ts"
import { UnsafeFileError } from "../../src/safefile/safefile.ts"
import { failureOf } from "../effects.ts"
import { afterTest, tempDir } from "../tempDirs.ts"
import { artifactOf, BODY, type Bytes, chunked, HALF, newInstall, serveContent, specOf } from "./helpers.ts"

const altered = new Uint8Array(BODY)
altered[0]! ^= 1
const zeros = new Uint8Array(BODY.length)
const longer = new Uint8Array([...BODY, 0])

test("an install verifies, tells its progress, and fetches again only when the file changed", async () => {
  const f = newInstall()
  expect(await f.install()).toBeUndefined()
  expect(f.read("m.bin")).toEqual(BODY)
  expect(fs.statSync(f.path("m.bin")).mode & 0o777).toBe(0o600)
  const kinds = f.events.map((e) => e.kind)
  expect(kinds.filter((kind, i) => kind !== kinds[i - 1])).toEqual([
    ...(["started", "download-progress", "verification-started", "verification-completed", "completed"] as const)
  ])
  expect(f.events[0]).toMatchObject({ modelId: "test-model", artifactCount: 1 })
  expect(f.events.findLast((e) => e.kind === "download-progress")).toMatchObject({
    ...{ filename: "m.bin", index: 1, downloaded: BODY.length, total: BODY.length, percent: 100 }
  })
  const verifiedBy = () => f.events.findLast((e) => e.kind === "verification-completed")?.verification
  expect(verifiedBy()).toBe("sha256")

  expect(await f.install()).toBeUndefined()
  expect([f.ranges.length, verifiedBy()]).toEqual([1, "cached-identity"])
  f.write("m.bin", altered)
  expect(await f.install()).toBeUndefined()
  expect(f.read("m.bin")).toEqual(BODY)
})

test.each<[string, () => Response, string]>([
  ["the wrong bytes", () => new Response(zeros), "Checksum mismatch"],
  ["an error page answered with 200", () => new Response("<html>please sign in</html>"), "Content-Length"]
])("%s never become the model", async (_, answer, says) => {
  const f = newInstall()
  f.answer = answer
  expect((await f.install())?.message).toContain(says)
  expect(f.names()).toEqual([])
})

test("a body that ends early is kept, and the next install goes on from it", async () => {
  const f = newInstall()
  f.answer = (_, data) => chunked(data.slice(0, HALF))
  expect((await f.install())?.message).toContain("download ended at")
  expect(f.names()).toEqual(["m.bin.partial"])
  expect(f.read("m.bin.partial")).toEqual(BODY.slice(0, HALF))
  f.answer = undefined
  expect(await f.install()).toBeUndefined()
  expect(f.ranges.at(-1)).toBe(`bytes=${HALF}-`)
  expect(f.read("m.bin")).toEqual(BODY)
})

test.each([
  ["no range", undefined],
  ["another start", `bytes 0-${BODY.length - 1}/${BODY.length}`],
  ["another total", `bytes ${HALF}-${BODY.length - 1}/${BODY.length + 1}`],
  ["a garbled range", "bytes nonsense"]
])("an answer that resumes with %s is not appended", async (_, range) => {
  const f = newInstall()
  f.write("m.bin.partial", BODY.slice(0, HALF))
  const headers: Record<string, string> = range === undefined ? {} : { "Content-Range": range }
  f.answer = (_request, data) => new Response(data.slice(HALF), { status: 206, headers })
  expect((await f.install())?.message).toContain("does not resume")
  expect(f.ranges).toEqual([`bytes=${HALF}-`, ""])
  expect(f.names()).toEqual(["m.bin.partial"])
  expect(f.read("m.bin.partial")).toEqual(BODY.slice(0, HALF))
})

test.each<[string, Record<string, Bytes>, Array<string>]>([
  ["a complete partial", { "m.bin.partial": BODY }, []],
  ["a corrupt complete partial", { "m.bin.partial": zeros }, [""]],
  ["an oversized partial", { "m.bin.partial": longer }, [""]],
  ["a truncated file", { "m.bin": BODY.slice(0, HALF) }, [`bytes=${HALF}-`]],
  ["a good file", { "m.bin": BODY }, []],
  ["an oversized file", { "m.bin": longer }, [""]],
  [
    "a truncated file and a longer partial",
    { "m.bin": BODY.slice(0, HALF / 2), "m.bin.partial": BODY.slice(0, HALF) },
    [`bytes=${HALF}-`]
  ]
])("with %s here, only what is missing is fetched", async (_, present, ranges) => {
  const f = newInstall()
  for (const [name, data] of Object.entries(present)) f.write(name, data)
  expect(await f.install()).toBeUndefined()
  expect(f.names()).toEqual(["m.bin"])
  expect(f.read("m.bin")).toEqual(BODY)
  expect(f.ranges).toEqual(ranges)
})

test("a source that ignores Range sends the whole file again", async () => {
  const f = newInstall()
  f.write("m.bin.partial", BODY.slice(0, HALF))
  f.answer = (_, data) => new Response(data)
  expect(await f.install()).toBeUndefined()
  expect(f.read("m.bin")).toEqual(BODY)
})

test("a failure on a later file keeps the earlier ones", async () => {
  const second: Bytes = new TextEncoder().encode("the second file's bytes")
  const f = newInstall({ "a.bin": BODY })
  f.spec = specOf(f.url, artifactOf("a.bin", BODY), { ...artifactOf("b.bin", second), role: "supplementary" })
  expect(await f.install()).toBeDefined()
  expect(f.events.at(-1)).toMatchObject({ kind: "failed", phase: "downloading" })
  expect(f.read("a.bin")).toEqual(BODY)
  const before = f.ranges.length
  f.files["b.bin"] = second
  expect(await f.install()).toBeUndefined()
  expect(f.ranges.length - before).toBe(1)
})

test.each([
  ["with ETags", '"old"', '"new"'],
  ["without them", "", ""]
])("two versions of a file joined by a resume are refused and cleared away: %s", async (_, before, after) => {
  const f = newInstall()
  const tag = (etag: string): Record<string, string> => (etag === "" ? {} : { ETag: etag })
  const another: Bytes = new TextEncoder().encode("other bytes ".repeat(1000))
  f.answer = (_request, data) => chunked(data.slice(0, HALF), tag(before))
  expect(await f.install()).toBeDefined()
  f.answer = (request) => {
    const changed = serveContent(request, another)
    for (const [name, value] of Object.entries(tag(after))) changed.headers.set(name, value)
    return changed
  }
  expect((await f.install())?.message.toLowerCase()).toContain("checksum")
  expect(f.ranges).toContain(`bytes=${HALF}-`)
  expect(f.names()).toEqual([])
  f.answer = undefined
  expect(await f.install()).toBeUndefined()
  expect(f.read("m.bin")).toEqual(BODY)
})

describe("the token", () => {
  const TOKEN = "hf_secretTokenValue"

  /** Installs from source, whose requests go to the test's own server, and returns the Authorization sent. */
  const sentTo = async (source: string, status = 200) => {
    const f = newInstall()
    if (status !== 200) f.answer = () => new Response(null, { status })
    f.spec = { ...f.spec, source }
    const sent: Array<string | null> = []
    const refused = await f.install({
      hfToken: TOKEN,
      fetch: (input, init) => {
        sent.push(new Headers(init?.headers).get("authorization"))
        return fetch(f.url + new URL(String(input)).pathname, init)
      }
    })
    return { sent: sent[0], refused }
  }

  test.each([
    ["https://huggingface.co/org/repo", `Bearer ${TOKEN}`],
    ["https://example.com/org/repo", null],
    ["http://huggingface.co/org/repo", null],
    ["https://huggingface.co.evil.example/org/repo", null]
  ])("sent to %s is %p", async (source, authorization) => {
    expect(await sentTo(source)).toEqual({ sent: authorization, refused: undefined })
  })

  test("is not in the error of a refused download", async () => {
    const { refused } = await sentTo("https://huggingface.co/org/repo", 403)
    expect(refused).toBeDefined()
    expect(refused!.message).not.toContain(TOKEN)
  })
})

test("the space an install needs leaves out what is already here", () => {
  const f = newInstall()
  const spec = specOf("http://x", artifactOf("a.bin", BODY), artifactOf("b.bin", BODY))
  const needed = () => Effect.runSync(requiredBytes(spec, f.dir))
  expect(needed()).toBe(2 * BODY.length)
  f.write("a.bin", BODY)
  expect(needed()).toBe(BODY.length)
  f.write("b.bin.partial", BODY.slice(0, 100))
  expect(needed()).toBe(BODY.length - 100)
})

test.each([
  ["without a checksum", { sha256: "" }, {}, "installation is disabled"],
  ["without a size", { expectedSizeBytes: 0 }, {}, "installation is disabled"],
  ["larger than the free space", {}, { available: () => Effect.succeed(1) }, "Insufficient disk space"]
])("a file %s is refused before anything is fetched", async (_, pinned, options, says) => {
  const f = newInstall()
  f.spec = specOf(f.url, { ...artifactOf("m.bin", BODY), ...pinned })
  expect((await f.install(options))?.message).toContain(says)
  expect(f.ranges).toEqual([])
})

test.skipIf(process.getuid?.() === 0)("a truncated file that cannot be moved is reported", async () => {
  const f = newInstall()
  f.write("m.bin", BODY.slice(0, 10))
  fs.chmodSync(f.dir, 0o500)
  afterTest(() => fs.chmodSync(f.dir, 0o700))
  expect((await f.install())?.message).toContain("rename")
})

test("a catalog source reaches public addresses only, unless allowed", async () => {
  const f = newInstall()
  expect(isBlocked(await f.install({ allowPrivate: false }))).toBe(true)
  expect(isBlocked(await failureOf(model(f.spec, f.dir, { available: () => Effect.succeed(2 ** 40) })))).toBe(true)
  expect(f.ranges).toEqual([])
  expect(await f.install({ allowPrivate: true })).toBeUndefined()
})

test("a link planted where an install writes is refused, and what it names is untouched", async () => {
  const elsewhere = tempDir()
  const own = join(elsewhere, "own")
  const sameBytes = join(elsewhere, "same-bytes")
  fs.writeFileSync(own, "someone's own\n")
  fs.writeFileSync(sameBytes, BODY)
  for (const [link, target] of [
    ["m.bin.partial", own],
    ["m.bin.partial", sameBytes],
    [".checksums.json", own]
  ] as const) {
    const f = newInstall()
    fs.symlinkSync(target, f.path(link))
    expect(await f.install()).toBeInstanceOf(UnsafeFileError)
    if (link === "m.bin.partial") expect(f.read("m.bin")).toBeUndefined()
  }
  expect(fs.readFileSync(own, "utf8")).toBe("someone's own\n")

  const onAnotherDisk = newInstall()
  fs.symlinkSync(sameBytes, onAnotherDisk.path("m.bin"))
  expect(await onAnotherDisk.install()).toBeUndefined()
  expect(onAnotherDisk.ranges).toEqual([])
})
