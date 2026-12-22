// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import {
  CODE_ADDRESS_REFUSED,
  CODE_LOCAL_PATH,
  CODE_PRIVATE_ADDRESS,
  DowngradeError,
  LOCAL_PATH_MESSAGE,
  RefusedError,
  redirectPolicy
} from "../../src/acquire/client.ts"
import { writeValidator } from "../../src/acquire/download.ts"
import { HashMismatchError, importPlan } from "../../src/acquire/fetch.ts"
import {
  CUSTOM_SOURCE_WARNING,
  importedDir,
  marshalProgress,
  type Progress,
  stagingDir
} from "../../src/acquire/plan.ts"
import { HF_PROFILE_ID, profilesPath, redactUrl, saveProfile } from "../../src/acquire/profiles.ts"
import { resolve, type Request } from "../../src/acquire/resolve.ts"
import { exportModel, HASH_AUTHORITATIVE, HASH_OBSERVED, HASH_USER, ROLE_PROJECTOR } from "../../src/models/model.ts"
import { SIDECARS } from "../../src/store/walFiles.ts"
import {
  setupAcquireTests,
  EPOCH,
  failure,
  ggufBytes,
  messageOf,
  outcome,
  quiet,
  Recorder,
  redirect,
  run,
  serve,
  serveRange,
  setEnv,
  sum,
  tempDir,
  writeGguf,
  writeProfileFile
} from "./helpers.ts"

setupAcquireTests()

const SECRET = "s3cr3t-header-value-9f1c"

// Acceptance: a public or authenticated Hugging Face import resolves an immutable revision; the token
// reaches only the Hugging Face origin.
test("Hugging Face import", async () => {
  const weights = ggufBytes("qwen3", 8192)
  const projector = ggufBytes("clip", 2048)
  const cdnRec = new Recorder()
  const hfRec = new Recorder()
  const cdn = serve((r) => {
    cdnRec.note(r)
    const path = new URL(r.url).pathname
    if (path.endsWith("/model-Q4_K_M.gguf")) return serveRange(r, weights)
    if (path.endsWith("/mmproj-model-f16.gguf")) return serveRange(r, projector)
    return new Response(null, { status: 404 })
  })
  const commit = "0123456789abcdef0123456789abcdef01234567"
  const hf = serve((r) => {
    hfRec.note(r)
    if (r.headers.get("authorization") !== "Bearer hf_testtoken123") return new Response(null, { status: 401 })
    const path = new URL(r.url).pathname
    if (path === "/api/models/org/model-GGUF/revision/main") {
      return Response.json({
        sha: commit,
        pipeline_tag: "image-text-to-text",
        cardData: { license: "apache-2.0" },
        siblings: [
          { rfilename: "model-Q4_K_M.gguf", size: 0, lfs: { sha256: sum(weights), size: weights.length } },
          { rfilename: "mmproj-model-f16.gguf", lfs: { sha256: sum(projector), size: projector.length } },
          { rfilename: "modeling_custom.py", size: 10 },
          { rfilename: "README.md", size: 10 }
        ]
      })
    }
    const prefix = `/org/model-GGUF/resolve/${commit}/`
    if (path.startsWith(prefix)) {
      // Like the Hub: redirect to a CDN on another origin with a signed URL.
      return redirect(`${cdn.url}/blobs/${path.slice(prefix.length)}?X-Amz-Signature=sig123secret`)
    }
    return new Response(null, { status: 404 })
  })
  setEnv("HF_ENDPOINT", hf.url)
  const root = tempDir()

  expect(messageOf(await failure(resolve(root, { source: "hf:org/model-GGUF" })))).toContain("gated or private")
  const p = await run(resolve(root, { source: "hf:org/model-GGUF", hfToken: "hf_testtoken123" }))
  expect([p.revision, p.task, p.license, p.files.length, p.custom]).toEqual([commit, "chat", "apache-2.0", 2, false])
  expect(p.files[0]?.hashTrust).toBe(HASH_AUTHORITATIVE)
  expect(p.files[1]?.role).toBe(ROLE_PROJECTOR)
  expect(p.files[1]?.required).toBe(false)
  const progress: Array<Progress> = []
  const res = await run(importPlan(root, p, (pr) => Effect.sync(() => void progress.push(pr))))
  const m = res.model
  expect(m.variants[0]?.architecture.value).toBe("qwen3")
  expect(m.variants[0]?.artifacts[0]?.source.revision).toBe(commit)
  expect(m.capabilities).toContain("vision")
  expect(cdnRec.anyHeader("hf_testtoken123")).toBe(false)
  for (const text of [progress.map(marshalProgress).join(","), exportModel(m)]) {
    expect(text).not.toContain("sig123secret")
    expect(text).not.toContain("hf_testtoken123")
  }
  expect(fs.existsSync(join(importedDir(root, m.id), "model-Q4_K_M.gguf"))).toBe(true)
  // Repository code is never planned.
  await failure(
    resolve(root, { source: "hf:org/model-GGUF", files: ["modeling_custom.py"], hfToken: "hf_testtoken123" })
  )
  expect(hfRec.seen.length).toBeGreaterThan(0)
})

// Acceptance: a direct URL shows the custom-source warning and supports private headers without
// exposing them in progress, errors, exports or redirects; an unpinned URL records an observed hash;
// a trusted-checksum mismatch prevents publication.
test("direct URL import", async () => {
  const weights = ggufBytes("qwen3", 16384)
  const otherRec = new Recorder()
  const mainRec = new Recorder()
  const other = serve((r) => {
    otherRec.note(r)
    return serveRange(r, weights)
  })
  const main = serve((r) => {
    mainRec.note(r)
    if (r.headers.get("x-api-key") !== SECRET) return new Response("missing key", { status: 403 })
    switch (new URL(r.url).pathname) {
      case "/files/model.gguf":
        return serveRange(r, weights)
      case "/redirect/model.gguf":
        return redirect(`${other.url}/model.gguf?token=signedvalue42`)
      case "/broken/model.gguf":
        return new Response("nope", { status: 500 })
    }
    return new Response(null, { status: 200 })
  })
  const root = tempDir()
  await run(saveProfile(root, { id: "vendor", origins: [main.url], headers: { "X-Api-Key": SECRET } }))
  expect(fs.statSync(profilesPath(root)).mode & 0o777).toBe(0o600)
  const at = (path: string, more: Partial<Request> = {}): Request => ({
    source: main.url + path,
    authProfile: "vendor",
    allowHttp: true,
    allowPrivate: true,
    confirmed: true,
    task: "chat",
    ...more
  })

  // Plain HTTP needs explicit consent and carries its own warning.
  await failure(resolve(root, { source: main.url + "/files/model.gguf", authProfile: "vendor" }))
  let p = await run(resolve(root, at("/files/model.gguf?sig=abc123")))
  expect(p.custom).toBe(true)
  expect(p.warnings.map((w) => w.code).join(",")).toBe("custom-source,insecure-http")
  expect(p.warnings[0]?.text).toBe(CUSTOM_SOURCE_WARNING)
  expect(p.totalBytes).toBe(weights.length)
  expect(p.display).not.toContain("abc123")
  let res = await run(importPlan(root, p))
  const a = res.model.variants[0]?.artifacts[0]
  expect([a?.hashTrust, a?.sha256, a?.source.authProfile]).toEqual([HASH_OBSERVED, sum(weights), "vendor"])
  const exported = exportModel(res.model)
  expect(exported).not.toContain("abc123")
  expect(exported).not.toContain(SECRET)

  // A redirect to another origin does not carry the profile's headers.
  p = await run(resolve(root, at("/redirect/model.gguf", { id: "redirected" })))
  await run(importPlan(root, p))
  expect(otherRec.anyHeader(SECRET)).toBe(false)
  expect(mainRec.anyHeader(SECRET)).toBe(true)

  // A wrong trusted checksum blocks publication.
  p = await run(resolve(root, at("/files/model.gguf", { id: "pinned", sha256: "ab".repeat(32) })))
  expect(await failure(importPlan(root, p))).toBeInstanceOf(HashMismatchError)
  expect(fs.existsSync(importedDir(root, "pinned"))).toBe(false)
  // The right one is recorded as the user's.
  p = await run(resolve(root, at("/files/model.gguf", { id: "pinned", sha256: sum(weights) })))
  res = await run(importPlan(root, p))
  expect(res.model.variants[0]?.artifacts[0]?.hashTrust).toBe(HASH_USER)

  // Errors never contain header values or signed query values.
  let err: unknown = await outcome(resolve(root, at("/broken/model.gguf?token=topsecretquery", { id: "broken" })))
  if (err === undefined) {
    p = await run(resolve(root, at("/broken/model.gguf?token=topsecretquery", { id: "broken" })))
    err = await failure(importPlan(root, p))
  }
  expect(err).toBeDefined()
  expect(messageOf(err)).not.toContain("topsecretquery")
  expect(messageOf(err)).not.toContain(SECRET)
  // Reserved headers cannot be set by a profile.
  await failure(saveProfile(root, { id: "bad", origins: [main.url], headers: { Range: "bytes=0-" } }))
})

test("resume and local", async () => {
  const weights = ggufBytes("qwen3", 64 * 1024)
  const ranges: Array<string> = []
  const srv = serve((r) => {
    ranges.push(r.headers.get("range") ?? "")
    return serveRange(r, weights)
  })
  const root = tempDir()
  let p = await run(
    resolve(root, { source: srv.url + "/m.gguf", allowHttp: true, allowPrivate: true, confirmed: true, task: "chat" })
  )
  // A previous attempt left the first 10,000 bytes.
  const st = stagingDir(root, p)
  fs.mkdirSync(st, { recursive: true, mode: 0o700 })
  fs.writeFileSync(join(st, "m.gguf.partial"), weights.subarray(0, 10000), { mode: 0o600 })
  await run(writeValidator(join(st, "m.gguf.partial"), EPOCH.toUTCString()))
  await run(importPlan(root, p))
  expect(ranges.at(-1)).toBe("bytes=10000-")
  expect(sum(fs.readFileSync(join(importedDir(root, p.id), "m.gguf")))).toBe(sum(weights))

  // Local files: copied, split sets completed or refused.
  const dir = tempDir()
  for (let i = 1; i <= 2; i++) {
    writeGguf(
      join(dir, `big-0000${i}-of-00003.gguf`),
      { "general.architecture": "qwen3", "split.count": 3, "split.no": i - 1 },
      2048
    )
  }
  const incomplete = await failure(
    resolve(root, { source: join(dir, "big-00001-of-00003.gguf"), allowLocal: true, task: "chat" })
  )
  expect(messageOf(incomplete)).toContain("big-00003-of-00003.gguf")
  writeGguf(
    join(dir, "big-00003-of-00003.gguf"),
    { "general.architecture": "qwen3", "split.count": 3, "split.no": 2 },
    2048
  )
  p = await run(resolve(root, { source: join(dir, "big-00002-of-00003.gguf"), allowLocal: true, task: "chat" }))
  expect(p.files).toHaveLength(3)
  const res = await run(importPlan(root, p))
  expect(res.model.variants[0]?.architecture.value).toBe("qwen3")
  const py = join(tempDir(), "train.py")
  fs.writeFileSync(py, "print('hi')")
  await failure(resolve(root, { source: py, allowLocal: true }))
})

test("redact URL", () => {
  expect(redactUrl("https://user:pw@cdn.example.com/a/b.gguf?X-Amz-Signature=abc&Expires=1#frag")).toBe(
    "https://cdn.example.com/a/b.gguf?Expires=REDACTED&X-Amz-Signature=REDACTED"
  )
})

// The Hugging Face token reaches a CDN origin only when the "huggingface" profile may list it, which
// this local one isn't; anonymous CDN downloads keep working without it.
test("HF token CDN scope", async () => {
  const weights = ggufBytes("qwen3", 4096)
  const cdnRec = new Recorder()
  const cdn = serve((r) => {
    cdnRec.note(r)
    return serveRange(r, weights)
  })
  const commit = "1111111111222222222233333333334444444444"
  const hf = serve((r) => {
    if (new URL(r.url).pathname.includes("/revision/")) {
      return Response.json({
        sha: commit,
        pipeline_tag: "text-generation",
        siblings: [{ rfilename: "m.gguf", lfs: { sha256: sum(weights), size: weights.length } }]
      })
    }
    return redirect(`${cdn.url}/xet/m.gguf?sig=x`)
  })
  setEnv("HF_ENDPOINT", hf.url)
  const root = tempDir()
  const importAs = async (id: string, token: string) => {
    const p = await run(quiet(resolve(root, { source: "hf:org/m", hfToken: token, id })))
    await run(importPlan(root, p))
  }
  await importAs("anonymous", "") // public repository, no token at all
  await importAs("tokened", "hf_scopetest123")
  expect(cdnRec.anyHeader("hf_scopetest123")).toBe(false)
  // This CDN isn't one of Hugging Face's own hosts, so the huggingface profile can't name it, and a
  // file that does gets it nothing.
  await failure(saveProfile(root, { id: HF_PROFILE_ID, origins: [cdn.url], headers: {} }))
  writeProfileFile(root, `{"profiles":[{"id":"huggingface","origins":["${cdn.url}"]}]}`)
  await importAs("planted", "hf_scopetest123")
  expect(cdnRec.anyHeader("hf_scopetest123")).toBe(false)
})

test("a redirect downgrade is refused", () => {
  expect(redirectPolicy("http://cdn.example.com/f", ["https://src.example.com/f"])).toBeInstanceOf(DowngradeError)
  expect(
    redirectPolicy("http://c.example.com/f", ["https://a.example.com/f", "https://b.example.com/f"])
  ).toBeInstanceOf(DowngradeError)
  expect(redirectPolicy("https://b.example.com/f", ["http://a.example.com/f"])).toBeUndefined()
})

/** Headers that must never get past inspection. */
const hostileGGUFs = (): Record<string, Uint8Array> => {
  const parts: Array<Uint8Array> = []
  const u32 = (n: number) => {
    const b = Buffer.alloc(4)
    b.writeUInt32LE(n)
    return b
  }
  const u64 = (n: bigint) => {
    const b = Buffer.alloc(8)
    b.writeBigUInt64LE(n)
    return b
  }
  const str = (s: string) => Buffer.concat([u64(BigInt(s.length)), Buffer.from(s)])
  const hugeSplit = Buffer.concat([
    u32(0x46554747),
    u32(3),
    u64(0n),
    u64(1n),
    str("split.count"),
    u32(10),
    u64(1_000_000_000_000n)
  ])
  parts.push(u32(0x46554747), u32(3), u64(0n), u64(1n), str("k"), u32(9))
  for (let i = 0; i < 1000; i++) parts.push(u32(9), u64(1n))
  return { "split-00001-of-00002.gguf": hugeSplit, "nested.gguf": Buffer.concat(parts) }
}

// Through a URL import: the file downloads, is refused at inspection, and leaves nothing published.
describe("an import refuses hostile headers", () => {
  for (const [name, body] of Object.entries(hostileGGUFs())) {
    test(name, async () => {
      const root = tempDir()
      const srv = serve((r) => serveRange(r, body))
      const p = await run(
        resolve(root, {
          source: `${srv.url}/${name}`,
          allowHttp: true,
          allowPrivate: true,
          id: "hostile",
          task: "chat"
        })
      )
      expect(messageOf(await failure(importPlan(root, p)))).toContain("not published")
      expect(fs.existsSync(importedDir(root, "hostile"))).toBe(false)
      expect(fs.existsSync(join(stagingDir(root, p), name))).toBe(false)
    })
  }
})

// Through a local path: refused while resolving, before anything is copied.
describe("resolving a local path refuses hostile headers", () => {
  for (const [name, body] of Object.entries(hostileGGUFs())) {
    test(name, async () => {
      const dir = tempDir()
      const path = join(dir, name)
      fs.writeFileSync(path, body, { mode: 0o600 })
      if (name === "split-00001-of-00002.gguf") {
        // The other part is present, so only the header can refuse it.
        fs.writeFileSync(join(dir, "split-00002-of-00002.gguf"), body, { mode: 0o600 })
      }
      const err = await failure(resolve(tempDir(), { source: path, allowLocal: true, id: "hostile", task: "chat" }))
      expect(messageOf(err)).toContain("cannot be imported")
    })
  }
})

// By default an import reaches public addresses only, including through a redirect, and the opt-in
// that lifts this is not something a request can set for itself.
test("imports keep to public addresses", async () => {
  let seen = 0
  const body = ggufBytes("qwen3", 2048)
  const srv = serve((r) => {
    seen++
    const u = new URL(r.url)
    if (u.pathname.includes("away")) return redirect(`http://127.0.0.1:${u.port}/m.gguf`)
    return serveRange(r, body)
  })
  const port = srv.port
  const root = tempDir()
  for (const source of [
    srv.url + "/m.gguf",
    `http://localhost:${port}/m.gguf`,
    `http://[::1]:${port}/m.gguf`,
    `http://[::ffff:127.0.0.1]:${port}/m.gguf`,
    `http://127.1:${port}/m.gguf`,
    `http://2130706433:${port}/m.gguf`,
    "http://169.254.169.254/latest/meta-data/m.gguf",
    "http://[fd00:ec2::254]/m.gguf",
    "http://10.0.0.1/m.gguf",
    "http://192.168.1.1/m.gguf"
  ]) {
    for (const confirmed of [false, true]) {
      seen = 0
      const err = await outcome(resolve(root, { source, allowHttp: true, confirmed, id: "x", task: "chat" }))
      expect({ source, confirmed, refused: err instanceof RefusedError, seen }).toEqual({
        source,
        confirmed,
        refused: true,
        seen: 0
      })
    }
  }
  const code = async (req: Request) => {
    const err = await failure(resolve(root, req))
    if (!(err instanceof RefusedError)) throw new Error(`${messageOf(err)}`)
    return err
  }
  // Whoever asks through the API or a page is told what to do, without settings.
  let r = await code({ source: srv.url + "/m.gguf", allowHttp: true, id: "x", task: "chat" })
  expect(r.code).toBe(CODE_PRIVATE_ADDRESS)
  expect(r.message).not.toContain("allow-private")
  expect(r.message).not.toContain("127.0.0.1")
  expect(r.message).toContain("Ask whoever runs")
  // The person at this computer is told how to allow it.
  r = await code({ source: srv.url + "/m.gguf", allowHttp: true, onHost: true, id: "x", task: "chat" })
  expect(r.code).toBe(CODE_PRIVATE_ADDRESS)
  expect(r.message).toContain("--allow-private")
  expect(r.message).toContain("--allow-private-imports")
  // What nothing can allow offers no way to allow it, even with the opt-in.
  for (const onHost of [false, true]) {
    r = await code({
      source: "http://169.254.169.254/m.gguf",
      allowHttp: true,
      allowPrivate: true,
      onHost,
      id: "x",
      task: "chat"
    })
    expect(r.code).toBe(CODE_ADDRESS_REFUSED)
    expect(r.message).not.toContain("allow")
  }
  // With the opt-in a LAN source works, end to end.
  const p = await run(
    resolve(root, {
      source: srv.url + "/m.gguf",
      allowHttp: true,
      allowPrivate: true,
      confirmed: true,
      id: "lan",
      task: "chat"
    })
  )
  await run(importPlan(root, p))
})

// A redirect to a private address is refused while downloading, as well as while resolving.
test("an import redirected to a private address is refused", async () => {
  let reached = 0
  const body = ggufBytes("qwen3", 2048)
  const target = serve((r) => {
    reached++
    return serveRange(r, body)
  })
  // HF_ENDPOINT names this host, so the first hop is allowed and the second is judged.
  const mirror = serve(() => redirect(`${target.url.replace("127.0.0.1", "localhost")}/m.gguf`))
  setEnv("HF_ENDPOINT", mirror.url)
  const err = await failure(
    resolve(tempDir(), {
      source: mirror.url + "/redirect/m.gguf",
      allowHttp: true,
      confirmed: true,
      id: "x",
      task: "chat"
    })
  )
  expect(err).toBeInstanceOf(RefusedError)
  expect(err instanceof RefusedError ? err.code : "").toBe(CODE_PRIVATE_ADDRESS)
  expect(reached).toBe(0)
})

// Nothing contacts a custom source before the person has accepted its warning.
test("a custom source is not contacted before confirmation", async () => {
  let seen = 0
  const body = ggufBytes("qwen3", 2048)
  const srv = serve((r) => {
    seen++
    return serveRange(r, body)
  })
  let p = await run(
    resolve(tempDir(), { source: srv.url + "/m.gguf", allowHttp: true, allowPrivate: true, id: "x", task: "chat" })
  )
  expect(seen).toBe(0)
  expect([p.custom, p.sizeKnown, p.files.length, p.files[0]?.filename]).toEqual([true, false, 1, "m.gguf"])
  p = await run(
    resolve(tempDir(), {
      source: srv.url + "/m.gguf",
      allowHttp: true,
      allowPrivate: true,
      confirmed: true,
      id: "x",
      task: "chat"
    })
  )
  expect([seen, p.sizeKnown, p.totalBytes]).toEqual([1, true, 2048])
})

// A local path needs the opt-in. An API caller cannot read the machine's files into the model store,
// or learn which exist.
test("local paths need the opt-in", async () => {
  const path = join(tempDir(), "weights.gguf")
  fs.writeFileSync(path, "print('hi')")
  for (const source of [path, "/no/such/file", "weights.gguf", "./weights.gguf", "../weights.gguf"]) {
    const err = await failure(resolve(tempDir(), { source, allowPrivate: true, id: "x", task: "chat" }))
    expect(err).toBeInstanceOf(RefusedError)
    expect(err instanceof RefusedError ? [err.code, err.message] : []).toEqual([CODE_LOCAL_PATH, LOCAL_PATH_MESSAGE])
  }
  await run(resolve(tempDir(), { source: path, allowLocal: true, id: "x", task: "chat" }))
})

test("parser tricks are refused or judged", async () => {
  let seen = 0
  const srv = serve(() => {
    seen++
    return new Response(null)
  })
  const port = srv.port
  for (const source of [
    `http://huggingface.co@127.0.0.1:${port}/m.gguf`,
    `http://huggingface.co:443@127.0.0.1:${port}/m.gguf`,
    `http://127.0.0.1:${port}/m.gguf#@huggingface.co`,
    `http://127.0.0.1:${port}\\@huggingface.co/m.gguf`,
    "http://user:pass@10.0.0.1/m.gguf",
    `http://127.0.0.1:${port}?@huggingface.co/m.gguf`
  ]) {
    expect(
      await outcome(resolve(tempDir(), { source, allowHttp: true, confirmed: true, id: "x", task: "chat" }))
    ).toBeDefined()
  }
  expect(seen).toBe(0)
})

// A name nothing refuses, and bytes that are only known once they're here. It stops before anything
// can load it, with nothing left behind.
test("an imported pickle is not published", async () => {
  const pickle = Buffer.from("\x80\x02}q\x00(X\x01\x00\x00\x00aq\x01K\x01u.padding to look like weights", "latin1")
  const srv = serve((r) => serveRange(r, pickle))
  const root = tempDir()
  const p = await run(
    resolve(root, {
      source: srv.url + "/pytorch_model.bin",
      allowHttp: true,
      allowPrivate: true,
      confirmed: true,
      task: "chat"
    })
  )
  expect(messageOf(await failure(importPlan(root, p)))).toContain("pickle")
  const left: Array<string> = []
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name))
      else if (e.name.startsWith("pytorch_model.bin")) left.push(e.name)
    }
  }
  walk(root)
  expect(left).toEqual([])
})

// Everything here is a valid model file, so the only thing that can refuse it is what it is.
describe("a part of the root's database is not imported", () => {
  const plant = (path: string) => writeGguf(path, { "general.architecture": "qwen3" }, 1024)
  const resolveFrom = (root: string, source: string) =>
    outcome(resolve(root, { source, allowLocal: true, task: "chat", id: "x" }))
  // The whole line, and name is the file's name alone: a refusal never shows a folder.
  const refused = async (root: string, source: string, name: string) => {
    const err = await resolveFrom(root, source)
    expect(err === undefined ? "" : messageOf(err)).toBe(
      `${name} is part of LocalBase's own database, so it can't be imported.`
    )
  }
  const setup = () => {
    const root = tempDir()
    const elsewhere = tempDir()
    const db = join(root, "local-base.db")
    plant(db)
    return { root, db, elsewhere }
  }
  for (const suffix of ["", ...SIDECARS]) {
    test("local-base.db" + suffix, async () => {
      const { root, db } = setup()
      if (suffix !== "") plant(db + suffix)
      await refused(root, db + suffix, "local-base.db" + suffix)
    })
  }
  test("a link to it", async () => {
    const { root, db, elsewhere } = setup()
    fs.symlinkSync(db, join(elsewhere, "m.gguf"))
    await refused(root, join(elsewhere, "m.gguf"), "m.gguf")
  })
  test("another name for it", async () => {
    const { root, db, elsewhere } = setup()
    fs.linkSync(db, join(elsewhere, "m.gguf"))
    await refused(root, join(elsewhere, "m.gguf"), "m.gguf")
  })
  test("a relative path", async () => {
    const { root } = setup()
    const cwd = process.cwd()
    process.chdir(root)
    try {
      await refused(root, "./local-base.db", "local-base.db")
    } finally {
      process.chdir(cwd)
    }
  })
  for (const [name, asked, linked] of [
    ["the part after", "big-00001-of-00002.gguf", "big-00002-of-00002.gguf"],
    ["the part before", "big-00002-of-00002.gguf", "big-00001-of-00002.gguf"]
  ] as const) {
    test("a split set with it as " + name, async () => {
      const { root, db, elsewhere } = setup()
      plant(join(elsewhere, asked))
      fs.symlinkSync(db, join(elsewhere, linked))
      await refused(root, join(elsewhere, asked), linked)
    })
  }
  // Not the root's: the same name somewhere else, and another root's database.
  test("the same name elsewhere", async () => {
    const { root, elsewhere } = setup()
    const same = join(elsewhere, "local-base.db")
    plant(same)
    expect(await resolveFrom(root, same)).toBeUndefined()
  })
  test("another root's database", async () => {
    const { root } = setup()
    const other = setup()
    expect(await resolveFrom(root, other.db)).toBeUndefined()
  })
})
