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
import { HF_PROFILE_ID, profilesPath, saveProfile } from "../../src/acquire/profiles.ts"
import { type Request as ImportRequest, resolve } from "../../src/acquire/resolve.ts"
import { exportModel, HASH_AUTHORITATIVE, HASH_OBSERVED, HASH_USER, ROLE_PROJECTOR } from "../../src/models/model.ts"
import { SIDECARS } from "../../src/store/walFiles.ts"
import { failureOf, run, setEnv, sha256 } from "../effects.ts"
import { newGGUF, u32, u64 } from "../gguf/builder.ts"
import { writeGGUF } from "../gguf/builder.ts"
import { afterTest, tempDir } from "../tempDirs.ts"
import { from, ggufBytes, MODIFIED, redirect, serve, serveFile, serveRange, writeProfiles } from "./helpers.ts"

const WEIGHTS = ggufBytes("qwen3", 16384)

const importFrom = async (root: string, request: ImportRequest, progress?: (p: Progress) => Effect.Effect<void>) =>
  (await run(importPlan(root, await run(resolve(root, request)), progress))).model

/** Everything under a directory, as paths from it. */
const filesUnder = (dir: string) => fs.readdirSync(dir, { recursive: true }).map(String)

test("a Hugging Face import is pinned to a commit, and its token goes to Hugging Face only", async () => {
  const projector = ggufBytes("clip", 2048)
  const cdn = serve((request, path) => serveRange(request, path.includes("mmproj") ? projector : WEIGHTS))
  const commit = "0123456789abcdef0123456789abcdef01234567"
  const file = (rfilename: string, body: Uint8Array) => ({
    rfilename,
    lfs: { sha256: sha256(body), size: body.length }
  })
  const hub = serve((request, path) => {
    if (request.headers.get("authorization") !== "Bearer hf_testtoken123") return new Response(null, { status: 401 })
    if (path === "/api/models/org/model-GGUF/revision/main") {
      return Response.json({
        ...{ sha: commit, pipeline_tag: "image-text-to-text", cardData: { license: "apache-2.0" } },
        siblings: [
          file("model-Q4_K_M.gguf", WEIGHTS),
          file("mmproj-model-f16.gguf", projector),
          { rfilename: "modeling_custom.py", size: 10 }
        ]
      })
    }
    const name = path.split(`/org/model-GGUF/resolve/${commit}/`)[1]!
    return redirect(`${cdn.url}/blobs/${name}?X-Amz-Signature=sig123secret`)
  })
  setEnv({ HF_ENDPOINT: hub.url })
  const root = tempDir()
  const request = { source: "hf:org/model-GGUF", hfToken: "hf_testtoken123" }

  expect((await failureOf(resolve(root, { source: request.source })))?.message).toContain("gated or private")
  expect(await failureOf(resolve(root, { ...request, files: ["modeling_custom.py"] }))).toBeDefined()
  const plan = await run(resolve(root, request))
  expect(plan).toMatchObject({ revision: commit, task: "chat", license: "apache-2.0", custom: false })
  expect(plan.files.map((f) => [f.hashTrust, f.role === ROLE_PROJECTOR, f.required])).toEqual([
    [HASH_AUTHORITATIVE, false, true],
    [HASH_AUTHORITATIVE, true, false]
  ])
  let shown = ""
  const progress = (p: Progress) => Effect.sync(() => void (shown += marshalProgress(p)))
  const { model } = await run(importPlan(root, plan, progress))
  expect(model.variants[0]?.architecture.value).toBe("qwen3")
  expect(model.variants[0]?.artifacts[0]?.source.revision).toBe(commit)
  expect(model.capabilities).toContain("vision")
  expect(filesUnder(importedDir(root, model.id))).toContain("model-Q4_K_M.gguf")
  expect(cdn.wasSent("hf_testtoken123")).toBe(false)
  for (const secret of ["sig123secret", "hf_testtoken123"]) expect(shown + exportModel(model)).not.toContain(secret)
})

test.each([
  ["the smallest", ["mmproj-small-8b-f16.gguf:9", "mmproj-small-8b-Q8_0.gguf:5"], "mmproj-small-8b-Q8_0.gguf"],
  ["not BF16", ["mmproj-BF16.gguf:9", "mmproj-F16.gguf:9", "mmproj-F32.gguf:18"], "mmproj-F16.gguf"],
  ["its own", ["mmproj-large-70b-f16.gguf:5", "mmproj-small-8b-f16.gguf:9"], "mmproj-small-8b-f16.gguf"],
  ["none for another model", ["mmproj-large-70b-f16.gguf:5", "mmproj-large-70b-Q8_0.gguf:4"], undefined]
])("of several image encoders an import takes %s", async (_, projectors, chosen) => {
  const siblings = ["Small-8B-Q4_K_M.gguf:20", ...projectors].map((entry) => {
    const [rfilename, size] = entry.split(":")
    return { rfilename, size: Number(size) }
  })
  const hub = serve(() => Response.json({ sha: "1".repeat(40), pipeline_tag: "image-text-to-text", siblings }))
  setEnv({ HF_ENDPOINT: hub.url })
  const plan = await run(resolve(tempDir(), { source: "hf:org/m" }))
  expect(plan.files.find((f) => f.role === ROLE_PROJECTOR)?.filename).toBe(chosen)
})

test("a Hugging Face token never follows a redirect to another host, even one its profile file names", async () => {
  const cdn = serveFile(WEIGHTS)
  const siblings = [{ rfilename: "m.gguf", lfs: { sha256: sha256(WEIGHTS), size: WEIGHTS.length } }]
  const hub = serve((_, path) =>
    path.includes("/revision/")
      ? Response.json({ sha: "1".repeat(40), pipeline_tag: "text-generation", siblings })
      : redirect(`${cdn.url}/xet/m.gguf?sig=x`)
  )
  setEnv({ HF_ENDPOINT: hub.url })
  const root = tempDir()
  await importFrom(root, { source: "hf:org/m", id: "anonymous" })
  const withToken = (id: string) => importFrom(root, { source: "hf:org/m", hfToken: "hf_scopetest123", id })
  await withToken("with-token")
  expect(await failureOf(saveProfile(root, { id: HF_PROFILE_ID, origins: [cdn.url], headers: {} }))).toBeDefined()
  writeProfiles(root, { id: HF_PROFILE_ID, origins: [cdn.url] })
  await withToken("with-planted-profile")
  expect(hub.wasSent("hf_scopetest123")).toBe(true)
  expect(cdn.wasSent("hf_scopetest123")).toBe(false)
})

test("a URL import warns, checks its checksum, and keeps its headers and signatures to itself", async () => {
  const SECRET = "s3cr3t-header-value-9f1c"
  const other = serveFile(WEIGHTS)
  const vendor = serve((request, path) => {
    if (request.headers.get("x-api-key") !== SECRET) return new Response("missing key", { status: 403 })
    if (path === "/away/model.gguf") return redirect(`${other.url}/model.gguf?token=signedvalue42`)
    if (path === "/broken/model.gguf") return new Response("nope", { status: 500 })
    return serveRange(request, WEIGHTS)
  })
  const root = tempDir()
  const profile = { id: "vendor", origins: [vendor.url] }
  await run(saveProfile(root, { ...profile, headers: { "X-Api-Key": SECRET } }))
  expect(fs.statSync(profilesPath(root)).mode & 0o777).toBe(0o600)
  expect(await failureOf(saveProfile(root, { ...profile, headers: { Range: "bytes=0-" } }))).toBeDefined()
  const at = (path: string, over: Partial<ImportRequest> = {}) =>
    from(vendor.url + path, { authProfile: "vendor", ...over })

  const insecure = at("/files/model.gguf", { allowHttp: false, allowPrivate: false, confirmed: false })
  expect(await failureOf(resolve(root, insecure))).toBeDefined()
  const plan = await run(resolve(root, at("/files/model.gguf?sig=abc123")))
  expect(plan.warnings.map((w) => w.code)).toEqual(["custom-source", "insecure-http"])
  expect(plan.warnings[0]?.text).toBe(CUSTOM_SOURCE_WARNING)
  expect([plan.custom, plan.totalBytes]).toEqual([true, WEIGHTS.length])
  const { model } = await run(importPlan(root, plan))
  expect(model.variants[0]?.artifacts[0]).toMatchObject({
    ...{ hashTrust: HASH_OBSERVED, sha256: sha256(WEIGHTS), source: { authProfile: "vendor" } }
  })
  for (const secret of ["abc123", SECRET]) expect(plan.display + exportModel(model)).not.toContain(secret)

  await importFrom(root, at("/away/model.gguf", { id: "redirected" }))
  expect([vendor.wasSent(SECRET), other.wasSent(SECRET)]).toEqual([true, false])

  const wrong = await run(resolve(root, at("/files/model.gguf", { id: "pinned", sha256: "ab".repeat(32) })))
  expect(await failureOf(importPlan(root, wrong))).toBeInstanceOf(HashMismatchError)
  expect(fs.existsSync(importedDir(root, "pinned"))).toBe(false)
  const right = await importFrom(root, at("/files/model.gguf", { id: "pinned", sha256: sha256(WEIGHTS) }))
  expect(right.variants[0]?.artifacts[0]?.hashTrust).toBe(HASH_USER)

  const broken = at("/broken/model.gguf?token=topsecretquery", { id: "broken" })
  const failed = await failureOf(resolve(root, broken).pipe(Effect.flatMap((p) => importPlan(root, p))))
  expect(failed).toBeDefined()
  expect(failed!.message).not.toContain("topsecretquery")
  expect(failed!.message).not.toContain(SECRET)
})

test("an interrupted import goes on from what it had", async () => {
  const source = serveFile(WEIGHTS)
  const root = tempDir()
  const plan = await run(resolve(root, from(`${source.url}/m.gguf`)))
  const partial = join(stagingDir(root, plan), "m.gguf.partial")
  fs.mkdirSync(stagingDir(root, plan), { recursive: true, mode: 0o700 })
  fs.writeFileSync(partial, WEIGHTS.subarray(0, 10000), { mode: 0o600 })
  await run(writeValidator(partial, MODIFIED))
  await run(importPlan(root, plan))
  expect(source.requests.at(-1)?.get("range")).toBe("bytes=10000-")
  expect(sha256(fs.readFileSync(join(importedDir(root, plan.id), "m.gguf")))).toBe(sha256(WEIGHTS))
})

test("a split local model is imported whole or not at all, and code never is", async () => {
  const dir = tempDir()
  const part = (n: number) => join(dir, `big-0000${n}-of-00003.gguf`)
  const write = (n: number) =>
    writeGGUF(part(n), { "general.architecture": "qwen3", "split.count": 3, "split.no": n - 1 }, 2048)
  const request = { source: part(2), allowLocal: true, task: "chat" }
  write(1)
  write(2)
  expect((await failureOf(resolve(tempDir(), request)))?.message).toContain("big-00003-of-00003.gguf")
  write(3)
  const { variants } = await importFrom(tempDir(), request)
  expect([variants[0]?.artifacts.length, variants[0]?.architecture.value]).toEqual([3, "qwen3"])
  const code = join(dir, "train.py")
  fs.writeFileSync(code, "print('hi')")
  expect(await failureOf(resolve(tempDir(), { ...request, source: code }))).toBeDefined()
})

test.each([
  ["http://cdn.example.com/f", ["https://src.example.com/f"], true],
  ["http://c.example.com/f", ["https://a.example.com/f", "https://b.example.com/f"], true],
  ["https://b.example.com/f", ["http://a.example.com/f"], false]
])("a redirect to %s from %j is a refused downgrade: %p", (to, via, refused) => {
  expect(redirectPolicy(to, via) instanceof DowngradeError).toBe(refused)
})

const nested = newGGUF(0, 1).str("k").put(u32(9))
for (let depth = 0; depth < 1000; depth++) nested.put(u32(9), u64(1))
const hugeSplit = newGGUF(0, 1).str("split.count").put(u32(10), u64(1_000_000_000_000))
const PICKLE = "\x80\x02}q\x00(X\x01\x00\x00\x00aq\x01K\x01u.padding to look like weights"

describe.each<[string, string, Uint8Array]>([
  ["a split of a trillion files", "split-00001-of-00002.gguf", hugeSplit.bytes()],
  ["a thousand nested arrays", "nested.gguf", nested.bytes()],
  ["a pickle", "pytorch_model.bin", Buffer.from(PICKLE, "latin1")]
])("a file that is %s", (_, name, body) => {
  test("is not published from a URL, and leaves nothing behind", async () => {
    const root = tempDir()
    const plan = await run(resolve(root, from(`${serveFile(new Uint8Array(body)).url}/${name}`)))
    expect((await failureOf(importPlan(root, plan)))?.message).toMatch(/not published|pickle/)
    expect(filesUnder(root).filter((path) => path.includes(name))).toEqual([])
  })

  test("is not taken from this computer", async () => {
    const dir = tempDir()
    for (const file of [name, "split-00002-of-00002.gguf"]) fs.writeFileSync(join(dir, file), body, { mode: 0o600 })
    const request = { source: join(dir, name), allowLocal: true, id: "x", task: "chat" }
    const root = tempDir()
    const refused = await failureOf(resolve(root, request).pipe(Effect.flatMap((plan) => importPlan(root, plan))))
    expect(refused?.message).toMatch(/cannot be imported|pickle/)
  })
})

describe("a file name that could be a path", () => {
  const STARTUP = "a\\..\\..\\..\\..\\..\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\x.gguf"

  test.each<[string, ReadonlyArray<string>]>([
    ["leads elsewhere on Windows", ["model.safetensors", STARTUP]],
    ["is a device there", ["model.safetensors", "nul.json"]],
    ["is another's in another case", ["model.safetensors", "sub/Model.safetensors"]],
    ["is one of a split set's", ["x\\y-00001-of-00002.gguf", "x\\y-00002-of-00002.gguf"]]
  ])("is refused before anything is fetched when it %s", async (_, names) => {
    const siblings = names.map((rfilename) => ({ rfilename, size: 4 }))
    const hub = serve(() => Response.json({ sha: "1".repeat(40), pipeline_tag: "text-generation", siblings }))
    setEnv({ HF_ENDPOINT: hub.url })
    const root = tempDir()
    expect((await failureOf(resolve(root, { source: "hf:org/m" })))?.message).toContain("can't save safely")
    expect([hub.requests.length, filesUnder(root)]).toEqual([1, []])
  })

  test("is refused again before a plan is carried out: nothing is written, and no file there is deleted", async () => {
    const source = serveFile(WEIGHTS)
    const root = tempDir()
    const plan = await run(resolve(root, from(`${source.url}/m.gguf`)))
    const asked = source.requests.length
    const beside = join(root, "models", ".staging", "kept.gguf")
    fs.mkdirSync(join(root, "models", ".staging"), { recursive: true })
    fs.writeFileSync(beside, "someone else's")
    const before = filesUnder(root)
    for (const filename of ["../kept.gguf", STARTUP, "..", "kept.gguf:x"]) {
      plan.files[0]!.filename = filename
      expect((await failureOf(importPlan(root, plan)))?.message).toContain("can't save safely")
    }
    expect([filesUnder(root), source.requests.length]).toEqual([before, asked])
    expect(fs.readFileSync(beside, "utf8")).toBe("someone else's")
  })
})

describe("imports keep to public addresses", () => {
  test("whatever the address is written as, confirmed or not", async () => {
    const local = serveFile(WEIGHTS)
    for (const host of [
      ...["127.0.0.1", "localhost", "[::1]", "[::ffff:127.0.0.1]", "127.1", "2130706433"].map(
        (h) => `${h}:${local.port}`
      ),
      ...["169.254.169.254", "[fd00:ec2::254]", "10.0.0.1", "192.168.1.1", "user:pass@10.0.0.1"],
      ...[`huggingface.co@127.0.0.1:${local.port}`, `huggingface.co:443@127.0.0.1:${local.port}`]
    ]) {
      for (const confirmed of [false, true]) {
        const refused = await failureOf(
          resolve(tempDir(), from(`http://${host}/m.gguf`, { allowPrivate: false, confirmed }))
        )
        expect([host, refused !== undefined]).toEqual([host, true])
        if (!host.includes("@")) expect(refused).toBeInstanceOf(RefusedError)
      }
    }
    for (const trick of ["/m.gguf#@huggingface.co", "\\@huggingface.co/m.gguf", "?@huggingface.co/m.gguf"]) {
      expect(await failureOf(resolve(tempDir(), from(local.url + trick, { allowPrivate: false })))).toBeDefined()
    }
    expect(local.requests).toEqual([])
  })

  test("through a redirect too", async () => {
    const local = serveFile(WEIGHTS)
    const mirror = serve(() => redirect(`http://localhost:${local.port}/m.gguf`))
    setEnv({ HF_ENDPOINT: mirror.url })
    const refused = await failureOf(resolve(tempDir(), from(`${mirror.url}/redirect/m.gguf`, { allowPrivate: false })))
    expect(refused).toMatchObject({ code: CODE_PRIVATE_ADDRESS })
    expect(local.requests).toEqual([])
  })

  test("and through a proxy, a redirect to a file of this computer imports nothing", async () => {
    const path = join(tempDir(), "m.gguf")
    fs.writeFileSync(path, WEIGHTS)
    const proxy = serve(() => redirect(`file://${path}`))
    setEnv({ HTTP_PROXY: proxy.url, http_proxy: undefined })
    const refused = await failureOf(resolve(tempDir(), from("http://models.example.com/m.gguf")))
    expect(proxy.requests.length).toBe(1)
    expect(refused).toMatchObject({ code: CODE_ADDRESS_REFUSED })
  })

  test.each([
    ["the API", {}, "10.0.0.1", CODE_PRIVATE_ADDRESS, /^(?!.*(allow-private|10\.0\.0\.1)).*Ask whoever runs/s],
    ["the host", { onHost: true }, "10.0.0.1", CODE_PRIVATE_ADDRESS, /--allow-private\b.*--allow-private-imports/s],
    ["the API", { allowPrivate: true }, "169.254.169.254", CODE_ADDRESS_REFUSED, /^(?!.*allow)/s],
    ["the host", { allowPrivate: true, onHost: true }, "169.254.169.254", CODE_ADDRESS_REFUSED, /^(?!.*allow)/s]
  ])("and a refusal tells %s with %j what can be done about %s", async (_, over, host, code, says) => {
    const request = from(`http://${host}/m.gguf`, { allowPrivate: false, confirmed: false, ...over })
    const refused = await failureOf(resolve(tempDir(), request))
    expect(refused).toMatchObject({ code, message: expect.stringMatching(says) })
  })
})

test("a custom source is not contacted before its warning is accepted", async () => {
  const source = serveFile(WEIGHTS)
  const request = from(`${source.url}/m.gguf`)
  const asked = await run(resolve(tempDir(), { ...request, confirmed: false }))
  expect(source.requests).toEqual([])
  expect(asked).toMatchObject({ custom: true, sizeKnown: false, files: [{ filename: "m.gguf" }] })
  const accepted = await run(resolve(tempDir(), request))
  expect(accepted).toMatchObject({ sizeKnown: true, totalBytes: WEIGHTS.length })
})

test("a local path needs the opt-in, and a refusal does not say whether it exists", async () => {
  const path = join(tempDir(), "weights.gguf")
  fs.writeFileSync(path, "print('hi')")
  for (const source of [path, "/no/such/file", "weights.gguf", "../weights.gguf"]) {
    const refused = await failureOf(resolve(tempDir(), from(source)))
    expect(refused).toMatchObject({ code: CODE_LOCAL_PATH, message: LOCAL_PATH_MESSAGE })
  }
  expect(await failureOf(resolve(tempDir(), from(path, { allowLocal: true })))).toBeUndefined()
})

describe("LocalBase's own database is not imported", () => {
  const plant = (path: string) => writeGGUF(path, { "general.architecture": "qwen3" }, 1024)
  const part = (n: number) => `big-0000${n}-of-00002.gguf`

  /** Makes a source in `elsewhere` from the root's database `db`, and names what a refusal calls it. */
  type Arrange = (db: string, elsewhere: string) => { source: string; called: string }
  const splitWith =
    (linked: number, asked: number): Arrange =>
    (db, elsewhere) => {
      plant(join(elsewhere, part(asked)))
      fs.symlinkSync(db, join(elsewhere, part(linked)))
      return { source: join(elsewhere, part(asked)), called: part(linked) }
    }
  const as =
    (link: (db: string, path: string) => void): Arrange =>
    (db, elsewhere) => {
      link(db, join(elsewhere, "m.gguf"))
      return { source: join(elsewhere, "m.gguf"), called: "m.gguf" }
    }

  test.each<[string, Arrange]>([
    ...["", ...SIDECARS].map((suffix): [string, Arrange] => [
      `local-base.db${suffix}`,
      (db) => {
        plant(db + suffix)
        return { source: db + suffix, called: `local-base.db${suffix}` }
      }
    ]),
    ["a link to it", as(fs.symlinkSync)],
    ["another name for it", as(fs.linkSync)],
    ["the second part of a split model", splitWith(2, 1)],
    ["the first part of a split model", splitWith(1, 2)],
    [
      "a relative path",
      (db) => {
        const before = process.cwd()
        afterTest(() => process.chdir(before))
        process.chdir(join(db, ".."))
        return { source: "./local-base.db", called: "local-base.db" }
      }
    ]
  ])("as %s", async (_, arrange) => {
    const root = tempDir()
    plant(join(root, "local-base.db"))
    const { source, called } = arrange(join(root, "local-base.db"), tempDir())
    const refused = await failureOf(resolve(root, from(source, { allowLocal: true })))
    expect(refused?.message).toBe(`${called} is part of LocalBase's own database, so it can't be imported.`)
  })

  test("but a file of the same name elsewhere is", async () => {
    const same = join(tempDir(), "local-base.db")
    plant(same)
    expect(await failureOf(resolve(tempDir(), from(same, { allowLocal: true })))).toBeUndefined()
  })
})
