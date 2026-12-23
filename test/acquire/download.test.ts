// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Resuming, integrity, stalls and limits of import downloads. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import type * as http from "node:http"
import { dirname, join } from "node:path"
import { newClient } from "../../src/acquire/client.ts"
import { download, validatorPath } from "../../src/acquire/download.ts"
import { Fetched, fetchPinned, fetchPlan, HashMismatchError, NOTE_FETCHED_AGAIN } from "../../src/acquire/fetch.ts"
import {
  Budget,
  budgetFor,
  checkSpace,
  CODE_NO_SPACE,
  CODE_TOO_LARGE,
  CODE_TOO_MANY,
  FREE_SPACE_EVERY,
  FREE_SPACE_RESERVE,
  MAX_UNKNOWN_SIZE_BYTES,
  pruneStaging,
  removeStaging,
  STAGING_MAX_AGE_MS
} from "../../src/acquire/limits.ts"
import {
  type Available,
  importedDir,
  plan,
  type Plan,
  plannedFile,
  type Progress,
  stagingDir
} from "../../src/acquire/plan.ts"
import { resolve } from "../../src/acquire/resolve.ts"
import { artifact, source } from "../../src/models/model.ts"
import { FileSystemError } from "../../src/safefile/safefile.ts"
import { failureOf, run, serveLocal, setEnv, sha256 } from "../effects.ts"
import { afterTest, tempDir } from "../tempDirs.ts"
import { endless, from, ggufBytes, serve, serveFile, serveNode, serveRange } from "./helpers.ts"

const tryDownload = async (
  url: string,
  partial: string,
  expected: number,
  rule: { readonly pinned: boolean; readonly onCannotResume?: Effect.Effect<void> }
) => {
  const client = await run(newClient(undefined, "", [], true, "https://huggingface.co"))
  const budget = new Budget(dirname(partial), expected)
  return failureOf(download(client, { url, partial, expected, budget, ...rule }))
}

describe("a pinned file", () => {
  const right = Buffer.from("the pinned bytes ".repeat(100))
  const wrong = Buffer.from(right)
  wrong[3]! ^= 0xff

  /** Fetches the pinned file into a directory that already holds `present`, from a source that has `served`. */
  const fetching = async (present: Uint8Array, served: Uint8Array) => {
    const hub = serveFile(new Uint8Array(served))
    setEnv({ HF_ENDPOINT: hub.url })
    const dir = tempDir()
    const path = join(dir, "m.gguf")
    fs.writeFileSync(path, present, { mode: 0o600 })
    const notes: Array<string> = []
    const progress = (p: Progress) => Effect.sync(() => void (p.note !== "" && notes.push(p.note)))
    const from = source({ kind: "huggingface", repo: "org/repo", revision: "a".repeat(40), path: "m.gguf" })
    const pinned = artifact({ filename: "m.gguf", sizeBytes: right.length, sha256: sha256(right), source: from })
    const failed = await failureOf(fetchPinned(dir, [pinned], "", progress))
    return { failed, notes, requests: hub.requests.length, has: fs.existsSync(path) && fs.readFileSync(path) }
  }

  test("already here with the right bytes is not fetched", async () => {
    expect(await fetching(right, right)).toEqual({ failed: undefined, notes: [], requests: 0, has: right })
  })

  test("already here with the wrong bytes is replaced", async () => {
    expect(await fetching(wrong, right)).toMatchObject({ failed: undefined, has: right })
  })

  test("wrong at its source too is fetched again once, then refused by name and removed", async () => {
    const { failed, notes, has } = await fetching(wrong, wrong)
    expect(failed).toBeInstanceOf(HashMismatchError)
    expect(failed).toMatchObject({ file: "m.gguf" })
    expect(notes).toEqual([NOTE_FETCHED_AGAIN])
    expect(has).toBe(false)
  })
})

describe("resuming", () => {
  const SIZE = 1 << 16
  const body = (letter: string) => Buffer.from(letter.repeat(SIZE))

  /** A source whose object can change between requests, and which breaks off after `cut` bytes. */
  const changeable = async ({ etag = "", ignoresIfRange = false } = {}) => {
    const served = { body: body("o"), etag, cut: SIZE / 2, ranged: 0 }
    const answer: http.RequestListener = (request, response) => {
      const { range, "if-range": ifRange } = request.headers
      if (range !== undefined) served.ranged++
      const honoured = range !== undefined && (ignoresIfRange || [undefined, served.etag].includes(ifRange as string))
      const start = honoured ? Number.parseInt(range.slice("bytes=".length)) : 0
      if (served.etag !== "") response.setHeader("ETag", served.etag)
      response.setHeader("Content-Length", SIZE - start)
      if (start > 0) response.writeHead(206, { "Content-Range": `bytes ${start}-${SIZE - 1}/${SIZE}` })
      const { cut } = served
      served.cut = 0
      if (cut === 0) response.end(served.body.subarray(start))
      else response.write(served.body.subarray(start, start + cut), () => response.socket?.destroy())
    }
    const url = await serveNode(answer)
    const partial = join(tempDir(), "m.gguf.partial")
    let notices = 0
    const onCannotResume = Effect.sync(() => void notices++)
    const attempt = (expected = 0) =>
      tryDownload(url, partial, expected, { pinned: expected > 0, ...(expected > 0 ? {} : { onCannotResume }) })
    return { served, partial, attempt, notices: () => notices }
  }

  test.each([
    ["that says which it is", { etag: '"v1"' }, 0],
    ["that does not say which it is", {}, 1],
    ["whose server resumes it all the same", { etag: '"v1"', ignoresIfRange: true }, 0]
  ])("an unpinned file %s never mixes two versions", async (_, options, notices) => {
    const f = await changeable(options)
    expect(await f.attempt()).toBeDefined()
    f.served.body = body("n")
    if (f.served.etag !== "") f.served.etag = '"v2"'
    expect(await f.attempt()).toBeUndefined()
    expect(fs.readFileSync(f.partial).equals(body("n"))).toBe(true)
    expect(fs.existsSync(validatorPath(f.partial))).toBe(false)
    expect(f.notices()).toBe(notices)
  })

  test("a pinned file goes on whatever its server says", async () => {
    const f = await changeable()
    expect(await f.attempt(SIZE)).toBeDefined()
    expect(await f.attempt(SIZE)).toBeUndefined()
    expect(fs.readFileSync(f.partial).equals(body("o"))).toBe(true)
    expect(f.served.ranged).toBe(1)
  })

  test("at another place than was asked for is not taken: the whole is fetched again", async () => {
    const whole = Buffer.from("0123456789")
    const partial = join(tempDir(), "m.gguf.partial")
    fs.writeFileSync(partial, whole.subarray(0, 4), { mode: 0o600 })
    const { url } = serve((request) =>
      request.headers.has("range")
        ? new Response(whole.subarray(2), { status: 206, headers: { "Content-Range": "bytes 2-9/10" } })
        : new Response(whole)
    )
    expect(await tryDownload(url, partial, whole.length, { pinned: true })).toBeUndefined()
    expect(fs.readFileSync(partial, "utf8")).toBe("0123456789")
  })

  test("that it cannot is said once, not at every try", async () => {
    const f = await changeable()
    for (let i = 0; i < 4; i++) {
      f.served.cut = SIZE / 2
      await f.attempt()
    }
    expect(f.notices()).toBe(1)
  })
})

test("a download that stalls ends, keeping what arrived", async () => {
  setEnv({ LOCALBASE_DOWNLOAD_IDLE_TIMEOUT_MS: "150" })
  const { url } = serveLocal(
    () => new Response(new ReadableStream({ start: (c) => c.enqueue(Buffer.from("partial")) }))
  )
  const partial = join(tempDir(), "a.partial")
  const began = Date.now()
  expect(await tryDownload(url, partial, 1 << 20, { pinned: true })).toBeDefined()
  expect(Date.now() - began).toBeLessThan(10_000)
  expect(fs.readFileSync(partial, "utf8")).toBe("partial")
})

const free =
  (bytes: number): Available =>
  () =>
    Effect.succeed(bytes)
const PLENTY = free(2 ** 50)

const planFrom = async (url: string, limits: Partial<Plan>) => {
  const root = tempDir()
  return { root, plan: Object.assign(await run(resolve(root, from(`${url}/m.gguf`))), limits) }
}
const filesIn = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir) : [])

test("a download of unknown size stops at the plan's limit, and when the disk fills, leaving nothing", async () => {
  let samples = 0
  const filling = () => Effect.sync(() => (++samples > 3 ? 1 << 10 : 2 ** 40))
  for (const [code, limits] of [
    [CODE_TOO_LARGE, { available: PLENTY, maxUnknownBytes: 1 << 20 }],
    [CODE_NO_SPACE, { available: filling, checkEvery: 128 << 10 }]
  ] as const) {
    const { root, plan } = await planFrom(endless().url, limits)
    expect(plan.sizeKnown).toBe(false)
    expect(await failureOf(fetchPlan(root, plan))).toMatchObject({ code })
    expect(filesIn(stagingDir(root, plan))).toEqual([])
  }
})

test("a size that cannot fit is refused before anything is fetched", async () => {
  let started = false
  const huge = serve((request) => {
    if (request.headers.get("range") !== "bytes=0-0") started = true
    return new Response("G", { status: 206, headers: { "Content-Range": "bytes 0-0/1000000000000000" } })
  })
  const { root, plan } = await planFrom(huge.url, { available: free(FREE_SPACE_RESERVE + 2 ** 30) })
  for (const step of [checkSpace(root, plan), fetchPlan(root, plan)]) {
    expect(await failureOf<unknown, Error>(step)).toMatchObject({
      code: CODE_NO_SPACE,
      message: expect.stringContaining("1.0 GiB")
    })
  }
  expect(fs.existsSync(stagingDir(root, plan))).toBe(false)
  expect(started).toBe(false)
})

const planned = (sizeBytes: number, available: Available) =>
  plan({
    ...{ id: "m", kind: "url", display: "x" },
    files: [plannedFile({ filename: "m.gguf", sizeBytes })],
    available
  })

test("resuming needs room for the rest only", async () => {
  const root = tempDir()
  const p = planned(150, free(FREE_SPACE_RESERVE + 100))
  expect(await failureOf(checkSpace(root, p))).toMatchObject({ code: CODE_NO_SPACE })
  fs.mkdirSync(stagingDir(root, p), { recursive: true, mode: 0o700 })
  fs.writeFileSync(join(stagingDir(root, p), "m.gguf.partial"), new Uint8Array(60), { mode: 0o600 })
  expect(await failureOf(checkSpace(root, p))).toBeUndefined()
})

test("free space that cannot be read does not stop an import", async () => {
  const unreadable = planned(2 ** 40, () => Effect.fail(new Error("no")))
  expect(await failureOf(checkSpace(tempDir(), unreadable))).toBeUndefined()
})

test.each([
  ["through the API", false, "Whoever runs this LocalBase can raise the limit", "local-base configure"],
  ["on the host", true, "local-base configure --import-max-unknown-gib <GiB>", "Whoever runs"]
])("a refusal at the limit says who can raise it: %s", async (_, onHost, says, omits) => {
  const budget = budgetFor(plan({ maxUnknownBytes: 1 << 20, onHost, available: PLENTY }), tempDir(), 0)
  expect(await failureOf(budget.check(1 << 20))).toBeUndefined()
  const refused = await failureOf(budget.check((1 << 20) + 1))
  expect(refused).toMatchObject({ code: CODE_TOO_LARGE })
  expect(refused!.message).toContain(says)
  expect(refused!.message).not.toContain(omits)
})

test("without a limit of its own a plan gets the default, and a stated size none", async () => {
  const { limit, every } = budgetFor(plan(), tempDir(), 0)
  expect([limit, every]).toEqual([MAX_UNKNOWN_SIZE_BYTES, FREE_SPACE_EVERY])
  expect(await failureOf(budgetFor(plan({ available: PLENTY }), tempDir(), 2 ** 30).check(2 ** 29))).toBeUndefined()
})

test("nothing is a model until it is published, and publishing replaces nothing", async () => {
  const body = ggufBytes("qwen3", 2048)
  const { root, plan } = await planFrom(serve((request) => serveRange(request, body)).url, { available: PLENTY })
  const fetched = await run(fetchPlan(root, plan))
  expect(fs.existsSync(importedDir(root, plan.id))).toBe(false)
  const { dir, model } = await run(fetched.publish)
  expect(fs.existsSync(join(dir, "m.gguf"))).toBe(true)
  expect(model.variants[0]?.artifacts[0]?.sha256).toBe(sha256(body))
  const again = new Fetched(tempDir(), dir, fetched.model, fetched.inspection, () => Effect.void)
  expect((await failureOf(again.publish))?.message).toContain("already imported")
})

test("a plan has a file limit", async () => {
  const dir = tempDir()
  for (let i = 1; i <= 3; i++) fs.writeFileSync(join(dir, `big-0000${i}-of-00003.gguf`), "x", { mode: 0o600 })
  const request = from(join(dir, "big-00001-of-00003.gguf"), { allowLocal: true, maxFiles: 2 })
  expect(await failureOf(resolve(tempDir(), request))).toMatchObject({ code: CODE_TOO_MANY })
})

const HOUR = 60 * 60 * 1000

/** A staging directory holding one partial file, each last written so long ago. */
const stage = (dir: string, dirAgeMs: number, fileAgeMs = dirAgeMs) => {
  const file = join(dir, "m.gguf.partial")
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, "x", { mode: 0o600 })
  for (const [path, ageMs] of [
    [file, fileAgeMs],
    [dir, dirAgeMs]
  ] as const) {
    const at = new Date(Date.now() - ageMs)
    fs.utimesSync(path, at, at)
  }
  return dir
}

test("an abandoned download is removed once it is old, unless it is this one or still written to", async () => {
  const root = tempDir()
  const at = (name: string) => join(root, "models", ".staging", name)
  const OLD = STAGING_MAX_AGE_MS + HOUR
  const old = stage(at("old"), OLD)
  const kept = stage(at("kept"), OLD)
  const others = [stage(at("fresh"), HOUR), stage(at("active"), OLD, 0), kept]
  await run(pruneStaging(root, kept))
  expect([old, ...others].map((dir) => fs.existsSync(dir))).toEqual([false, true, true, true])
})

test.skipIf(process.getuid?.() === 0)(
  "staging that cannot be removed is skipped by pruning and reported by removal",
  async () => {
    const root = tempDir()
    const p = plan({ id: "m" })
    const dir = stage(stagingDir(root, p), STAGING_MAX_AGE_MS + HOUR)
    fs.chmodSync(dir, 0o500)
    afterTest(() => fs.chmodSync(dir, 0o700))
    await run(pruneStaging(root, ""))
    expect(fs.existsSync(dir)).toBe(true)
    expect(await failureOf(removeStaging(root, p))).toBeInstanceOf(FileSystemError)
  }
)
