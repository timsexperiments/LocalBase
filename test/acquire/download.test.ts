// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Resuming, integrity, stalls and limits of import downloads. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import type * as http from "node:http"
import { dirname, join } from "node:path"
import { type Client, newClient } from "../../src/acquire/client.ts"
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
import {
  setupAcquireTests,
  endless,
  failure,
  ggufBytes,
  messageOf,
  outcome,
  refusedCode,
  run,
  serve,
  serveNode,
  serveRange,
  setEnv,
  sum,
  tempDir
} from "./helpers.ts"

setupAcquireTests()

const client = (): Promise<Client> => run(newClient(undefined, "", [], true, "https://huggingface.co"))

const tryDownload = async (
  url: string,
  partial: string,
  expected: number,
  rule: { readonly pinned: boolean; readonly onCannotResume?: Effect.Effect<void> }
) =>
  outcome(download(await client(), { url, partial, expected, budget: new Budget(dirname(partial), expected), ...rule }))

const pinnedArtifact = (right: Uint8Array) =>
  artifact({
    filename: "m.gguf",
    sizeBytes: right.length,
    sha256: sum(right),
    source: source({ kind: "huggingface", repo: "org/repo", revision: "a".repeat(40), path: "m.gguf" })
  })

// A pinned file already on disk with the right size and the wrong bytes is not the pinned file.
test("fetchPinned checks what is already there", async () => {
  const right = Buffer.from("the pinned bytes ".repeat(100))
  let served = 0
  const srv = serve((r) => {
    served++
    return serveRange(r, right)
  })
  setEnv("HF_ENDPOINT", srv.url)
  const art = pinnedArtifact(right)
  const dir = tempDir()
  const final = join(dir, "m.gguf")
  const wrong = Buffer.from(right)
  wrong[3] = (wrong[3] ?? 0) ^ 0xff
  fs.writeFileSync(final, wrong, { mode: 0o600 })
  const err = await outcome(fetchPinned(dir, [art], ""))
  if (err !== undefined) expect(err).toBeInstanceOf(HashMismatchError)
  else expect(sum(fs.readFileSync(final))).toBe(sum(right))
  // What is right stays, with nothing fetched.
  fs.writeFileSync(final, right, { mode: 0o600 })
  served = 0
  await run(fetchPinned(dir, [art], ""))
  expect(served).toBe(0)
})

/**
 * Serves one object at a time, and can change it between requests, as a URL that isn't pinned may.
 * It honors If-Range as a real server does.
 */
class ResumingServer {
  body: Uint8Array = new Uint8Array()
  etag = ""
  /** when set, the next response stops after this many bytes */
  cut = 0
  /** ignores If-Range, as some servers and proxies do */
  deaf = false
  /** the requests that carried If-Range */
  ifRanges = 0
  ranged = 0

  handle(r: http.IncomingMessage, w: http.ServerResponse): void {
    if (this.etag !== "") w.setHeader("ETag", this.etag)
    let start = 0
    const range = r.headers["range"]
    if (range !== undefined) {
      this.ranged++
      const ifr = r.headers["if-range"]
      if (ifr !== undefined) this.ifRanges++
      if (ifr === undefined || ifr === this.etag || this.deaf)
        start = Number(range.replace(/^bytes=/, "").replace(/-$/, ""))
    }
    w.setHeader("Content-Length", String(this.body.length - start))
    if (start > 0) {
      w.setHeader("Content-Range", `bytes ${start}-${this.body.length - 1}/${this.body.length}`)
      w.statusCode = 206
    }
    const out = this.body.subarray(start)
    const n = this.cut
    this.cut = 0
    if (n > 0) {
      w.write(out.subarray(0, n), () => w.socket?.destroy())
      return
    }
    w.end(out)
  }
}

// An unpinned URL whose object changes mid-download must not produce a file that is part of each.
describe("resume across a changed object", () => {
  const size = 1 << 16
  const old = Buffer.from("o".repeat(size))
  const changed = Buffer.from("n".repeat(size))
  for (const [name, tags] of [
    ["the server gives an ETag", ['"v1"', '"v2"']],
    ["the server gives none", ["", ""]]
  ] as const) {
    test(name, async () => {
      const s = new ResumingServer()
      s.body = old
      s.etag = tags[0]
      s.cut = size / 2
      const srv = await serveNode((r, w) => s.handle(r, w))
      const partial = join(tempDir(), "m.gguf.partial")
      let notices = 0
      const rule = { pinned: false, onCannotResume: Effect.sync(() => void notices++) }
      expect(await tryDownload(srv.url, partial, 0, rule)).toBeDefined()
      s.body = changed
      s.etag = tags[1]
      expect(await tryDownload(srv.url, partial, 0, rule)).toBeUndefined()
      expect(fs.readFileSync(partial).equals(changed)).toBe(true)
      expect(fs.existsSync(validatorPath(partial))).toBe(false)
      expect(notices).toBe(tags[0] === "" ? 1 : 0)
      if (tags[0] !== "") expect(s.ifRanges).toBe(1)
    })
  }
})

// A server that ignores If-Range and resumes anyway says which object it sent, and that is checked.
test("resume from a server that ignores If-Range", async () => {
  const size = 1 << 16
  const changed = Buffer.from("n".repeat(size))
  const s = new ResumingServer()
  s.body = Buffer.from("o".repeat(size))
  s.etag = '"v1"'
  s.cut = size / 2
  s.deaf = true
  const srv = await serveNode((r, w) => s.handle(r, w))
  const partial = join(tempDir(), "m.gguf.partial")
  expect(await tryDownload(srv.url, partial, 0, { pinned: false })).toBeDefined()
  s.body = changed
  s.etag = '"v2"'
  expect(await tryDownload(srv.url, partial, 0, { pinned: false })).toBeUndefined()
  expect(fs.readFileSync(partial).equals(changed)).toBe(true)
})

// A pin makes resuming safe whatever the server says, because the hash decides: it still resumes.
test("a pinned download resumes", async () => {
  const size = 1 << 16
  const body = Buffer.from("x".repeat(size))
  const s = new ResumingServer()
  s.body = body
  s.cut = size / 2
  const srv = await serveNode((r, w) => s.handle(r, w))
  const partial = join(tempDir(), "m.gguf.partial")
  expect(await tryDownload(srv.url, partial, size, { pinned: true })).toBeDefined()
  expect(await tryDownload(srv.url, partial, size, { pinned: true })).toBeUndefined()
  expect(fs.readFileSync(partial).equals(body)).toBe(true)
  expect(s.ranged).toBe(1)
})

// Told once, not per retry: a source with no validator that keeps failing.
test("cannot resume is said once", async () => {
  const size = 1 << 16
  const s = new ResumingServer()
  s.body = Buffer.from("x".repeat(size))
  const srv = await serveNode((r, w) => s.handle(r, w))
  const partial = join(tempDir(), "m.gguf.partial")
  let notices = 0
  for (let i = 0; i < 4; i++) {
    s.cut = size / 2
    await tryDownload(srv.url, partial, 0, { pinned: false, onCannotResume: Effect.sync(() => void notices++) })
  }
  expect(notices).toBe(1)
})

// A second mismatch, after fetching again, is an error naming the file. The note says what happened.
test("fetchPinned says when it fetches again", async () => {
  const right = Buffer.from("the pinned bytes ".repeat(100))
  const wrong = Buffer.from(right)
  wrong[3] = (wrong[3] ?? 0) ^ 0xff
  let served: Uint8Array = wrong // the pinned source itself is wrong
  const srv = serve((r) => serveRange(r, served))
  setEnv("HF_ENDPOINT", srv.url)
  const art = pinnedArtifact(right)
  const dir = tempDir()
  const final = join(dir, "m.gguf")
  fs.writeFileSync(final, wrong, { mode: 0o600 })
  let notes: Array<string> = []
  const progress = (p: Progress) =>
    Effect.sync(() => {
      if (p.note !== "") notes.push(p.note)
    })
  const err = await failure(fetchPinned(dir, [art], "", progress))
  expect(err).toBeInstanceOf(HashMismatchError)
  expect(err instanceof HashMismatchError ? err.file : "").toBe("m.gguf")
  expect(notes).toEqual([NOTE_FETCHED_AGAIN])
  expect(fs.existsSync(final)).toBe(false)
  served = right
  notes = []
  await run(fetchPinned(dir, [art], "", progress))
  expect(fs.readFileSync(final).equals(right)).toBe(true)
  expect(notes).toEqual([])
})

// An import from a server that stops sending ends, keeping what arrived.
test("an import download that stalls ends", async () => {
  setEnv("LOCALBASE_DOWNLOAD_IDLE_TIMEOUT_MS", "150")
  let release: () => void = () => {}
  const released = new Promise<void>((r) => (release = r))
  const srv = serve(
    () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("partial"))
          },
          pull: () => released
        })
      )
  )
  const partial = join(tempDir(), "a.partial")
  const started = Date.now()
  try {
    expect(await tryDownload(srv.url, partial, 1 << 20, { pinned: true })).toBeDefined()
  } finally {
    release()
  }
  expect(Date.now() - started).toBeLessThan(10_000)
  expect(fs.readFileSync(partial, "utf8")).toBe("partial")
})

// ---- limits

/** A plan's free space when there is plenty of it. */
const plenty: Available = () => Effect.succeed(2 ** 50)

const resolveFrom = (root: string, src: string) =>
  run(resolve(root, { source: src, allowHttp: true, allowPrivate: true, confirmed: true, id: "m", task: "chat" }))

const staged = (root: string, p: Plan) => {
  try {
    return fs.readdirSync(stagingDir(root, p))
  } catch {
    return []
  }
}

// A source that does not say how big a file is cannot send for ever.
test("an unknown size has a budget", async () => {
  const root = tempDir()
  const p = await resolveFrom(root, endless().url + "/m.gguf")
  p.available = plenty
  p.maxUnknownBytes = 1 << 20
  expect(p.sizeKnown).toBe(false)
  expect(refusedCode(await failure(fetchPlan(root, p)))).toBe(CODE_TOO_LARGE)
  expect(staged(root, p)).toEqual([])
})

// A running download stops before it uses the space the database and logs need, whatever the source
// claimed, and it frees what it used.
test("a download leaves the reserve", async () => {
  const root = tempDir()
  const p = await resolveFrom(root, endless().url + "/m.gguf")
  let calls = 0
  p.checkEvery = 128 << 10
  p.available = () =>
    Effect.sync(() => {
      calls++
      return calls > 3 ? 1 << 10 : 2 ** 40 // something else filled the disk meanwhile
    })
  expect(refusedCode(await failure(fetchPlan(root, p)))).toBe(CODE_NO_SPACE)
  expect(staged(root, p)).toEqual([])
})

// What a source says it will send is checked before anything is written.
test("a claimed size must fit", async () => {
  const root = tempDir()
  let started = false
  const srv = serve((r) => {
    if (r.headers.get("range") === "bytes=0-0") {
      return new Response("G", { status: 206, headers: { "Content-Range": "bytes 0-0/1000000000000000" } })
    }
    started = true
    return new Response(null)
  })
  const p = await resolveFrom(root, srv.url + "/m.gguf")
  p.available = () => Effect.succeed(FREE_SPACE_RESERVE + 2 ** 30) // 1 GiB usable
  const err = await failure(checkSpace(root, p))
  expect(refusedCode(err)).toBe(CODE_NO_SPACE)
  expect(messageOf(err)).toContain("1.0 GiB")
  expect(refusedCode(await failure(fetchPlan(root, p)))).toBe(CODE_NO_SPACE)
  expect(fs.existsSync(stagingDir(root, p))).toBe(false)
  expect(started).toBe(false)
})

// What is already staged counts: resuming needs only the rest.
test("a resume needs only the rest", async () => {
  const root = tempDir()
  const p = plan({
    id: "m",
    kind: "url",
    display: "x",
    files: [plannedFile({ filename: "m.gguf", sizeBytes: 150 })],
    available: () => Effect.succeed(FREE_SPACE_RESERVE + 100) // 100 bytes usable
  })
  expect(refusedCode(await failure(checkSpace(root, p)))).toBe(CODE_NO_SPACE)
  const st = stagingDir(root, p)
  fs.mkdirSync(st, { recursive: true, mode: 0o700 })
  fs.writeFileSync(join(st, "m.gguf.partial"), new Uint8Array(60), { mode: 0o600 })
  expect(await outcome(checkSpace(root, p))).toBeUndefined()
})

// A disk that cannot be read does not stop an import: the running check still applies.
test("unreadable free space does not refuse", async () => {
  const p = plan({
    id: "m",
    kind: "url",
    display: "x",
    files: [plannedFile({ filename: "m.gguf", sizeBytes: 2 ** 40 })],
    available: () => Effect.fail(new Error("no"))
  })
  expect(await outcome(checkSpace(tempDir(), p))).toBeUndefined()
})

// Nothing is a model until it is published.
test("fetch publishes nothing", async () => {
  const root = tempDir()
  const body = ggufBytes("qwen3", 2048)
  const srv = serve((r) => serveRange(r, body))
  const p = await resolveFrom(root, srv.url + "/m.gguf")
  p.available = plenty
  const f = await run(fetchPlan(root, p))
  expect(fs.existsSync(importedDir(root, "m"))).toBe(false)
  const res = await run(f.publish)
  expect(fs.existsSync(join(res.dir, "m.gguf"))).toBe(true)
  // Something published under that id meanwhile is not replaced.
  const f2 = new Fetched(tempDir(), res.dir, f.model, f.inspection, () => Effect.void)
  expect(messageOf(await failure(f2.publish))).toContain("already imported")
})

test("a plan has a file limit", async () => {
  const dir = tempDir()
  for (let i = 1; i <= 3; i++) fs.writeFileSync(join(dir, `big-0000${i}-of-00003.gguf`), "x", { mode: 0o600 })
  const err = await failure(
    resolve(tempDir(), { source: join(dir, "big-00001-of-00003.gguf"), allowLocal: true, task: "chat", maxFiles: 2 })
  )
  expect(refusedCode(err)).toBe(CODE_TOO_MANY)
})

// An abandoned download is kept for resuming, but not for ever.
test("staging is pruned", async () => {
  const root = tempDir()
  const base = join(root, "models", ".staging")
  const make = (name: string, ageMs: number) => {
    const d = join(base, name)
    fs.mkdirSync(d, { recursive: true, mode: 0o700 })
    const f = join(d, "m.gguf.partial")
    fs.writeFileSync(f, "x", { mode: 0o600 })
    const at = new Date(Date.now() - ageMs)
    fs.utimesSync(f, at, at)
    fs.utimesSync(d, at, at)
    return d
  }
  const hour = 60 * 60 * 1000
  const old = make("old", STAGING_MAX_AGE_MS + hour)
  const fresh = make("fresh", hour)
  const kept = make("kept", STAGING_MAX_AGE_MS + hour)
  // A file written recently keeps an old directory.
  const active = make("active", STAGING_MAX_AGE_MS + hour)
  const now = new Date()
  fs.utimesSync(join(active, "m.gguf.partial"), now, now)
  const then = new Date(Date.now() - STAGING_MAX_AGE_MS - hour)
  fs.utimesSync(active, then, then)
  await run(pruneStaging(root, kept))
  expect([old, fresh, kept, active].map((d) => fs.existsSync(d))).toEqual([false, true, true, true])
})

// A root's own limit replaces the default, and the refusal says how to raise it in words that suit
// who is reading: the command on the host, a plain sentence elsewhere.
describe("the unknown-size limit comes from the plan", () => {
  for (const [name, onHost, want, not] of [
    ["through the API", false, "Whoever runs this LocalBase can raise the limit", "local-base configure"],
    ["on the host", true, "local-base configure --import-max-unknown-gib <GiB>", "Whoever runs"]
  ] as const) {
    test(name, async () => {
      const b = budgetFor(plan({ maxUnknownBytes: 1 << 20, onHost, available: plenty }), tempDir(), 0)
      expect(await outcome(b.check(1 << 20))).toBeUndefined()
      const err = await failure(b.check((1 << 20) + 1))
      expect(refusedCode(err)).toBe(CODE_TOO_LARGE)
      expect(messageOf(err)).toContain(want)
      expect(messageOf(err)).not.toContain(not)
    })
  }
  test("the defaults", async () => {
    // No limit set on the plan: the default, and a stated size isn't limited at all.
    const b = budgetFor(plan(), tempDir(), 0)
    expect([b.limit, b.every]).toEqual([MAX_UNKNOWN_SIZE_BYTES, FREE_SPACE_EVERY])
    expect(await outcome(budgetFor(plan({ available: plenty }), tempDir(), 2 ** 30).check(2 ** 29))).toBeUndefined()
  })
})

// Through a real download, a plan's own limit is what stops a source with no stated size.
test("a download keeps to the plan's limit", async () => {
  const root = tempDir()
  const p = await run(
    resolve(root, {
      source: endless().url + "/m.gguf",
      allowHttp: true,
      allowPrivate: true,
      confirmed: true,
      id: "limited",
      task: "chat"
    })
  )
  p.maxUnknownBytes = 256 << 10
  expect(refusedCode(await failure(fetchPlan(root, p)))).toBe(CODE_TOO_LARGE)
})

test("an imported file's sha256 is what was received", async () => {
  const body = ggufBytes("qwen3", 2048)
  const srv = serve((r) => serveRange(r, body))
  const root = tempDir()
  const p = await resolveFrom(root, srv.url + "/m.gguf")
  const res = await run((await run(fetchPlan(root, p))).publish)
  expect(res.model.variants[0]?.artifacts[0]?.sha256).toBe(sum(body))
})
