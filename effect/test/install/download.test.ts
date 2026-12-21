// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/install: download_char_test.go (downloads against a fake server; nothing touches the
 * network), guard_test.go and symlink_test.go.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { requiredBytes } from "../../src/catalog/download.ts"
import { type Event, model } from "../../src/install/install.ts"
import { isBlocked } from "../../src/netguard/netguard.ts"
import { UnsafeFileError } from "../../src/safefile/safefile.ts"
import {
  artifactOf,
  artifactServer,
  chunked,
  env,
  errorText,
  exists,
  failure,
  installTo,
  modelBytes,
  plenty,
  readOr,
  sha256Hex,
  specWith,
  tempDir,
  text
} from "./helpers.ts"

const modelText = text(modelBytes)

test("TestDownloadInstallsAndVerifies", async () => {
  const srv = artifactServer({ "m.bin": modelBytes })
  const dir = join(tempDir(), "models")
  const kinds: Array<string> = []
  const s = specWith(srv.url, artifactOf("m.bin", modelBytes))
  expect(
    await installTo(dir, s, (e) => {
      if (kinds.length === 0 || kinds[kinds.length - 1] !== e.kind) kinds.push(e.kind)
    })
  ).toBeUndefined()
  expect(readOr(join(dir, "m.bin"))).toBe(modelText)
  expect(fs.statSync(join(dir, "m.bin")).mode & 0o777).toBe(0o600)
  expect(exists(join(dir, "m.bin.partial"))).toBe(false)
  expect(kinds.join(",")).toBe("started,download-progress,verification-started,verification-completed,completed")
  // Reinstalling downloads nothing and hashes nothing: the identity recorded after publishing is trusted.
  const before = srv.requests()
  let how = ""
  for (let i = 0; i < 3; i++) {
    expect(
      await installTo(dir, s, (e) => {
        if (e.kind === "verification-completed") how = e.verification
      })
    ).toBeUndefined()
    expect([srv.requests() - before, how]).toEqual([0, "cached-identity"])
  }
  // A change to the file, same size, is noticed.
  const changed = new Uint8Array(modelBytes)
  changed[0] = changed[0]! ^ 1
  fs.writeFileSync(join(dir, "m.bin"), changed, { mode: 0o600 })
  expect(await installTo(dir, s)).toBeUndefined()
  expect(readOr(join(dir, "m.bin"))).toBe(modelText)
  expect(srv.requests()).toBeGreaterThan(before)
})

test("TestDownloadChecksumMismatch", async () => {
  const srv = artifactServer({ "m.bin": new Uint8Array(modelBytes.length) })
  const dir = join(tempDir(), "models")
  const err = await installTo(dir, specWith(srv.url, artifactOf("m.bin", modelBytes)))
  expect(errorText(err)).toContain("Checksum mismatch")
  for (const name of ["m.bin", "m.bin.partial"]) expect(exists(join(dir, name))).toBe(false)
})

// A short body keeps what arrived, and the next install resumes from there.
test("TestDownloadResumesAShortBody", async () => {
  const half = modelBytes.length / 2
  const srv = artifactServer({ "m.bin": modelBytes })
  let first = true
  srv.handle = (_req, data) => {
    if (!first) return undefined
    first = false
    return chunked(data.slice(0, half)) // no Content-Length, so the short body ends cleanly
  }
  const dir = join(tempDir(), "models")
  const s = specWith(srv.url, artifactOf("m.bin", modelBytes))
  expect(errorText(await installTo(dir, s))).toContain("download ended at")
  expect(fs.statSync(join(dir, "m.bin.partial")).size).toBe(half)
  expect(exists(join(dir, "m.bin"))).toBe(false)
  expect(await installTo(dir, s)).toBeUndefined()
  expect(srv.ranges[srv.ranges.length - 1]).toBe(`bytes=${half}-`)
  expect(readOr(join(dir, "m.bin"))).toBe(modelText)
})

// A resume is only appended to when the server really resumed from that byte.
describe("TestDownloadRefusesABadResume", () => {
  const half = modelBytes.length / 2
  const total = modelBytes.length
  const cases: Record<string, { answer: (data: Uint8Array) => Response; want: string }> = {
    "ignores Range, sends all": { answer: (data) => new Response(data), want: "Expected an HTTP 206" },
    "206 with no Content-Range": {
      answer: (data) => new Response(data.slice(half), { status: 206 }),
      want: "Expected an HTTP 206"
    },
    "another start": {
      answer: (data) =>
        new Response(data, { status: 206, headers: { "Content-Range": `bytes 0-${total - 1}/${total}` } }),
      want: "does not describe"
    },
    "another total": {
      answer: (data) =>
        new Response(data.slice(half), {
          status: 206,
          headers: { "Content-Range": `bytes ${half}-${total - 1}/${total + 1}` }
        }),
      want: "does not describe"
    },
    garbled: {
      answer: () => new Response(null, { status: 206, headers: { "Content-Range": "bytes nonsense" } }),
      want: "Invalid Content-Range"
    }
  }
  for (const [name, c] of Object.entries(cases)) {
    test(name, async () => {
      const srv = artifactServer({ "m.bin": modelBytes })
      srv.handle = (_req, data) => c.answer(data)
      const dir = tempDir()
      const partial = join(dir, "m.bin.partial")
      fs.writeFileSync(partial, modelBytes.slice(0, half), { mode: 0o600 })
      expect(errorText(await installTo(dir, specWith(srv.url, artifactOf("m.bin", modelBytes))))).toContain(c.want)
      expect(readOr(partial)).toBe(text(modelBytes.slice(0, half)))
    })
  }
})

// An error page answered with 200 never becomes the model.
test("TestDownloadHTMLErrorPage", async () => {
  const srv = artifactServer({ "m.bin": modelBytes })
  srv.handle = () => new Response("<html>please sign in</html>", { headers: { "Content-Type": "text/html" } })
  const dir = tempDir()
  expect(errorText(await installTo(dir, specWith(srv.url, artifactOf("m.bin", modelBytes))))).toContain(
    "Content-Length"
  )
  for (const name of ["m.bin", "m.bin.partial"]) expect(exists(join(dir, name))).toBe(false)
})

// What is already on disk decides what is fetched.
describe("TestDownloadUsesWhatIsThere", () => {
  const half = modelBytes.length / 2
  const plusX = new Uint8Array([...modelBytes, "x".charCodeAt(0)])
  const cases: Record<string, { final?: Uint8Array; partial?: Uint8Array; requests: number; lastRange: string }> = {
    "a complete partial": { partial: modelBytes, requests: 0, lastRange: "" },
    "a corrupt complete partial": { partial: new Uint8Array(modelBytes.length), requests: 1, lastRange: "" },
    "an oversized partial": { partial: plusX, requests: 1, lastRange: "" },
    "a truncated final file": { final: modelBytes.slice(0, half), requests: 1, lastRange: `bytes=${half}-` },
    "a verified final file": { final: modelBytes, requests: 0, lastRange: "" },
    "an oversized final file": { final: plusX, requests: 1, lastRange: "" },
    "a truncated final, a partial": {
      final: modelBytes.slice(0, half / 2),
      partial: modelBytes.slice(0, half),
      requests: 1,
      lastRange: `bytes=${half}-`
    }
  }
  for (const [name, c] of Object.entries(cases)) {
    test(name, async () => {
      const srv = artifactServer({ "m.bin": modelBytes })
      const dir = tempDir()
      if (c.final) fs.writeFileSync(join(dir, "m.bin"), c.final, { mode: 0o600 })
      if (c.partial) fs.writeFileSync(join(dir, "m.bin.partial"), c.partial, { mode: 0o600 })
      expect(await installTo(dir, specWith(srv.url, artifactOf("m.bin", modelBytes)))).toBeUndefined()
      expect(readOr(join(dir, "m.bin"))).toBe(modelText)
      expect(exists(join(dir, "m.bin.partial"))).toBe(false)
      expect(srv.requests()).toBe(c.requests)
      if (c.requests > 0) expect(srv.ranges[srv.ranges.length - 1]).toBe(c.lastRange)
    })
  }
})

// A failure on a later file keeps the earlier ones, so a retry does not refetch them.
test("TestDownloadManyArtifacts", async () => {
  const second = new TextEncoder().encode("the second file's bytes")
  const srv = artifactServer({ "a.bin": modelBytes })
  const dir = tempDir()
  const s = specWith(srv.url, artifactOf("a.bin", modelBytes), {
    ...artifactOf("b.bin", second),
    role: "supplementary"
  })
  expect(await installTo(dir, s)).toBeDefined()
  expect(readOr(join(dir, "a.bin"))).toBe(modelText)
  const before = srv.requests()
  srv.files.set("b.bin", second)
  expect(await installTo(dir, s)).toBeUndefined()
  expect(srv.requests() - before).toBe(1)
})

// The token goes only to https://huggingface.co, and never into an error.
test("TestDownloadTokenOnlyToHuggingFace", async () => {
  const token = "hf_secretTokenValue"
  const srv = artifactServer({ "m.bin": modelBytes })
  env.HF_TOKEN = ""
  /** Go's rewriteTransport: records each request, then sends it to the test server. */
  const rewrite = (seen: Array<Headers>) => (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input))
    seen.push(new Headers(init?.headers))
    return fetch(srv.url + u.pathname, init)
  }
  const run = async (source: string) => {
    const seen: Array<Headers> = []
    const s = { ...specWith(source, artifactOf("m.bin", modelBytes)), source }
    expect(
      await failure(model(s, tempDir(), { hfToken: token, available: plenty, fetch: rewrite(seen) }))
    ).toBeUndefined()
    return seen[0]?.get("authorization") ?? ""
  }
  expect(await run("https://huggingface.co/org/repo")).toBe("Bearer " + token)
  for (const other of [
    "https://example.com/org/repo",
    "http://huggingface.co/org/repo",
    "https://huggingface.co.evil.example/org/repo"
  ]) {
    expect([other, await run(other)]).toEqual([other, ""])
  }
  srv.handle = () => new Response(null, { status: 403 })
  const err = await failure(
    model(specWith("https://huggingface.co/org/repo", artifactOf("m.bin", modelBytes)), tempDir(), {
      hfToken: token,
      available: plenty,
      fetch: rewrite([])
    })
  )
  expect(err).toBeDefined()
  expect(errorText(err)).not.toContain(token)
  delete env.HF_TOKEN
})

test("TestRequiredBytes", () => {
  const dir = tempDir()
  const s = specWith("http://x", artifactOf("a.bin", modelBytes), artifactOf("b.bin", modelBytes))
  const total = modelBytes.length
  expect(Effect.runSync(requiredBytes(s, dir))).toBe(2 * total)
  fs.writeFileSync(join(dir, "a.bin"), modelBytes, { mode: 0o600 })
  expect(Effect.runSync(requiredBytes(s, dir))).toBe(total)
  fs.writeFileSync(join(dir, "b.bin.partial"), modelBytes.slice(0, 100), { mode: 0o600 })
  expect(Effect.runSync(requiredBytes(s, dir))).toBe(total - 100)
})

test("TestInstallRefusesBeforeDownloading", async () => {
  const srv = artifactServer({ "m.bin": modelBytes })
  const noHash = { ...artifactOf("m.bin", modelBytes), sha256: "" }
  expect(errorText(await installTo(tempDir(), specWith(srv.url, noHash)))).toContain("installation is disabled")
  const noSize = { ...artifactOf("m.bin", modelBytes), expectedSizeBytes: 0 }
  expect(errorText(await installTo(tempDir(), specWith(srv.url, noSize)))).toContain("installation is disabled")
  const err = await failure(
    model(specWith(srv.url, artifactOf("m.bin", modelBytes)), tempDir(), {
      allowPrivate: true,
      available: () => Effect.succeed(1)
    })
  )
  expect(errorText(err)).toContain("Insufficient disk space")
  expect(srv.requests()).toBe(0)
})

// The sizes are fmt's %.2f: a tie rounds to even (1.125 GiB is 1.12, 0.375 GiB is 0.38).
test("the disk space message rounds as Go's %.2f does", async () => {
  const dir = tempDir()
  const big = { ...artifactOf("m.bin", modelBytes), expectedSizeBytes: 1152 * 2 ** 20 }
  const s = specWith("http://x", big)
  const err = await failure(model(s, dir, { allowPrivate: true, available: () => Effect.succeed(3 * 2 ** 27) }))
  expect(errorText(err)).toBe(
    `Insufficient disk space to install "${s.modelId}": requires 1.12 GiB, 0.38 GiB available at ${dir}.`
  )
})

// A catalog file is pinned, so a resume that joins two objects can't get through: the object
// changes under a resume, with and without an ETag, and the install refuses at the checksum. The
// bad partial goes, so the next try starts clean and succeeds.
describe("TestResumeAcrossAChangedObjectIsRefused", () => {
  const other = new TextEncoder().encode("other bytes ".repeat(1000))
  expect(other.length).toBe(modelBytes.length)
  const half = modelBytes.length / 2
  for (const [name, etags] of Object.entries({ "with an ETag": ['"old"', '"new"'], "without one": ["", ""] })) {
    test(name, async () => {
      const srv = artifactServer({ "m.bin": modelBytes })
      let requests = 0
      let ranged = 0
      srv.handle = (req, data) => {
        requests++
        if (req.headers.get("range") !== null) ranged++
        const headers: Record<string, string> = {}
        if (requests === 1) {
          // a short first answer, of what the catalog pinned
          if (etags[0] !== "") headers.ETag = etags[0]!
          return chunked(data.slice(0, half), { headers })
        }
        if (requests === 2 || requests === 3) {
          // then the object has changed
          const r = serveContentOf(req, other)
          if (etags[1] !== "") r.headers.set("ETag", etags[1]!)
          return r
        }
        return undefined
      }
      const dir = join(tempDir(), "models")
      const s = specWith(srv.url, artifactOf("m.bin", modelBytes))
      let err: unknown
      for (let attempt = 0; attempt < 2; attempt++) {
        err = await installTo(dir, s)
        if (err !== undefined && errorText(err).toLowerCase().includes("checksum")) break
      }
      expect(errorText(err).toLowerCase()).toContain("checksum")
      expect(ranged).toBeGreaterThan(0)
      expect(exists(join(dir, "m.bin"))).toBe(false)
      expect(exists(join(dir, "m.bin.partial"))).toBe(false)
      requests = 10
      expect(await installTo(dir, s)).toBeUndefined()
      expect(readOr(join(dir, "m.bin"))).toBe(modelText)
    })
  }
})

const serveContentOf = (req: Request, data: Uint8Array): Response => {
  const m = /^bytes=(\d+)-$/.exec(req.headers.get("range") ?? "")
  if (m !== null) {
    const start = Number(m[1])
    return new Response(data.slice(start), {
      status: 206,
      headers: { "Content-Range": `bytes ${start}-${data.length - 1}/${data.length}` }
    })
  }
  return new Response(data)
}

// A truncated file that can't become the partial is reported, not downloaded past.
test.skipIf(process.getuid?.() === 0)("TestATruncatedFileThatCannotMoveIsReported", async () => {
  const srv = artifactServer({ "m.bin": modelBytes })
  const dir = join(tempDir(), "models")
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(join(dir, "m.bin"), modelBytes.slice(0, 10), { mode: 0o600 })
  fs.chmodSync(dir, 0o500)
  try {
    expect(errorText(await installTo(dir, specWith(srv.url, artifactOf("m.bin", modelBytes))))).toContain("rename")
  } finally {
    fs.chmodSync(dir, 0o700)
  }
})

// A catalog entry can come from a remote feed, so its source reaches public addresses only unless
// the person has opted in (guard_test.go).
test("TestInstallKeepsToPublicAddresses", async () => {
  const data = new TextEncoder().encode("model bytes")
  let reached = 0
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => {
      reached++
      return new Response(data)
    }
  })
  try {
    const s = {
      ...specWith(`http://127.0.0.1:${server.port}`, artifactOf("m.bin", data)),
      modelId: "m",
      source: `http://127.0.0.1:${server.port}/org/m`,
      repositoryRevision: "rev"
    }
    const err = await failure(model(s, tempDir(), { available: plenty }))
    expect([isBlocked(err), reached]).toEqual([true, 0])
    expect(await failure(model(s, tempDir(), { available: plenty, allowPrivate: true }))).toBeUndefined()
    expect(reached).toBe(1)
  } finally {
    void server.stop(true)
  }
})

// A link at the partial path gets no downloaded bytes, and the cache file is not followed either
// (symlink_test.go).
test("TestDownloadRefusesAPlantedPartial", async () => {
  const data = new TextEncoder().encode("the model's bytes")
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(data) })
  try {
    const url = `http://127.0.0.1:${server.port}`
    const spec = { ...specWith(url, artifactOf("m.bin", data)), modelId: "link-test" }
    expect(spec.artifacts[0]?.sha256).toBe(sha256Hex(data))
    const install = (dir: string) => failure(model(spec, dir, { allowPrivate: true, available: plenty }))
    const dir = tempDir()
    const target = join(tempDir(), "victim")
    const content = "someone's own\n"
    fs.writeFileSync(target, content, { mode: 0o644 })
    fs.symlinkSync(target, join(dir, "m.bin.partial"))
    expect(await install(dir)).toBeInstanceOf(UnsafeFileError)
    expect(readOr(target)).toBe(content)

    // A link whose target has exactly the right bytes must not become the model.
    const exact = join(tempDir(), "same-bytes")
    fs.writeFileSync(exact, data, { mode: 0o644 })
    const dir2 = tempDir()
    fs.symlinkSync(exact, join(dir2, "m.bin.partial"))
    expect(await install(dir2)).toBeInstanceOf(UnsafeFileError)
    expect(exists(join(dir2, "m.bin"))).toBe(false)

    // A symlinked final model file with the right bytes stays allowed: weights on another disk are
    // a plausible setup, and nothing is written through it.
    const dir3 = tempDir()
    fs.symlinkSync(exact, join(dir3, "m.bin"))
    expect(await install(dir3)).toBeUndefined()

    const clean = tempDir()
    fs.symlinkSync(target, join(clean, ".checksums.json"))
    expect(await install(clean)).toBeInstanceOf(UnsafeFileError)
    expect(readOr(target)).toBe(content)
  } finally {
    void server.stop(true)
  }
})

test("events carry Go's fields", async () => {
  const srv = artifactServer({ "m.bin": modelBytes })
  const events: Array<Event> = []
  expect(
    await installTo(tempDir(), specWith(srv.url, artifactOf("m.bin", modelBytes)), (e) => events.push(e))
  ).toBeUndefined()
  expect(events[0]).toMatchObject({ kind: "started", modelId: "char-model", artifactCount: 1 })
  const last = events.filter((e) => e.kind === "download-progress").pop()
  expect(last).toMatchObject({
    filename: "m.bin",
    index: 1,
    downloaded: modelBytes.length,
    total: modelBytes.length,
    percent: 100
  })
  expect(events.find((e) => e.kind === "verification-completed")?.verification).toBe("sha256")
  const failed: Array<Event> = []
  await installTo(tempDir(), specWith(srv.url, artifactOf("missing.bin", modelBytes)), (e) => failed.push(e))
  expect(failed.pop()).toMatchObject({ kind: "failed", phase: "downloading" })
})
