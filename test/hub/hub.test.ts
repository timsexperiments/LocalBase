// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { mac } from "../memory/memorytest.ts"
import { expect, test } from "bun:test"
import { Effect, Result } from "effect"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import * as B from "../../src/backends/backends.ts"
import { parseAnnotations } from "../../src/catalog/annotations.ts"
import { builtInCatalog, loadLayers } from "../../src/catalog/catalog.ts"
import { parseFeed } from "../../src/catalog/feed.ts"
import { describedModel, entryChoices } from "../../src/hub/choices.ts"
import { commercialStatus, likelyKind } from "../../src/hub/classify.ts"
import { cachePath, Client } from "../../src/hub/client.ts"
import { catalogNotes, discover, previewRepository, resolveHubEntry } from "../../src/hub/discovery.ts"
import { entryJson, generateEntry, vPrediction } from "../../src/hub/entry.ts"
import { type ModelInfo, parseModelInfo } from "../../src/hub/info.ts"
import {
  auxiliaryGGUF,
  HubError,
  modelIdFor,
  parseReference,
  pastedRepository,
  quantOf,
  referenceJson
} from "../../src/hub/reference.ts"
import { startOf } from "../../src/hub/starts.ts"
import { failureOf, run, serveLocal } from "../effects.ts"
import { REPO } from "../fixture.ts"
import { PICTURES, safetensorsHeader } from "../models/pictures.ts"
import { capture } from "../runtime/logs.ts"
import { tempDir } from "../tempDirs.ts"
import { cachingRoot, HUB_TESTDATA, recordedHub } from "./helpers.ts"
import repositories from "./testdata/repositories.json" with { type: "json" }

interface Outcome {
  readonly ok?: unknown
  readonly error?: string | null
}

interface Golden {
  readonly models: ReadonlyArray<{
    readonly repo: string
    readonly info: unknown
    readonly likely: unknown
    readonly choices: Outcome
    readonly vPrediction: string | null
    readonly entries: ReadonlyArray<{ readonly selector: string | null; readonly result: Outcome }>
  }>
  readonly explicitID: Outcome
  readonly badID: Outcome
  readonly searches: ReadonlyArray<{ kind: string; query: string; limit: number; result: Outcome }>
  readonly previews: ReadonlyArray<{ readonly repo: string; readonly preview: Outcome; readonly notes: unknown }>
  readonly references: ReadonlyArray<{ readonly value: string; readonly result: Outcome }>
  readonly quants: ReadonlyArray<{ path: string; quant: string | null; llm: string; stt: string; image: string }>
  readonly licenses: ReadonlyArray<{ readonly license: string | null; readonly status: string }>
  readonly discovery: Outcome
}

const golden = JSON.parse(fs.readFileSync(join(HUB_TESTDATA, "golden.json"), "utf8")) as Golden

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value) ?? "null")
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))
const orNull = (text: string) => (text === "" ? null : text)

const matches = (label: string, got: Result.Result<unknown, unknown>, want: Outcome) => {
  const outcome = Result.isFailure(got) ? { error: messageOf(got.failure) } : { ok: plain(got.success) }
  expect(outcome, label).toEqual(typeof want.error === "string" ? { error: want.error } : { ok: plain(want.ok) })
}

const resultOf = <A, E>(effect: Effect.Effect<A, E>) => run(Effect.result(effect))

test("repositories, their choices and the entries made from them come out as recorded", async () => {
  const { client, missing } = recordedHub()
  const catalog = builtInCatalog()
  const infos = new Map<string, ModelInfo>()
  for (const m of golden.models) {
    const found = await resultOf(client.modelInfo(m.repo))
    if (Result.isFailure(found)) {
      expect({ error: messageOf(found.failure) } as unknown, m.repo).toEqual(m.info)
      continue
    }
    const info = found.success
    infos.set(m.repo, info)
    const { id, sha, schedulerPrediction } = info
    expect({ id, sha, schedulerPrediction: orNull(schedulerPrediction) } as unknown, m.repo).toEqual(m.info)
    expect(plain(likelyKind(info.pipelineTag, info.tags, info.id, info.library)), m.repo).toEqual(m.likely)
    const choices = Result.map(entryChoices(info), (c) => ({
      ...{ kind: c.kind, choices: c.files.map((f) => f.path), default: c.default?.path ?? null },
      ...{ pipeline: orNull(c.pipeline), lora: orNull(c.lora) }
    }))
    matches(`${m.repo} choices`, choices, m.choices)
    expect(orNull(vPrediction(info, "")), m.repo).toBe(m.vPrediction)
    for (const { selector, result } of m.entries) {
      const entry = generateEntry(catalog, info, { repo: m.repo, selector: selector ?? "" }, "")
      matches(`${m.repo}:${selector}`, Result.map(entry, entryJson), result)
    }
  }
  const repo = "ggerganov/whisper.cpp"
  const named = (id: string, selector = "ggml-base.en-q8_0.bin") =>
    Result.map(generateEntry(catalog, infos.get(repo)!, { repo, selector }, id), (e) => e.spec)
  matches("explicit id", named("my-whisper"), golden.explicitID)
  matches("bad id", named("Bad ID", ""), golden.badID)
  expect(Result.isSuccess(named("a".repeat(128)))).toBe(true)
  const tooLong = named("a".repeat(129))
  expect(Result.isFailure(tooLong) && tooLong.failure).toBeInstanceOf(HubError)
  expect(missing).toEqual([])
})

const MACHINE = mac(64)

test("searches, previews and catalog notes come out as recorded", async () => {
  const { client, missing } = recordedHub()
  for (const s of golden.searches) {
    matches(`${s.kind} ${s.query}`, await resultOf(client.search(s.kind, s.query, s.limit)), s.result)
  }
  matches("discovery", await resultOf(discover(client, builtInCatalog(), "llm", "qwen coder", MACHINE, 20, 12)), {
    ...golden.discovery
  })
  const feed = Result.getOrThrow(parseFeed(fs.readFileSync(join(REPO, "catalog", "feed-v2.json"))))
  const { annotations } = parseAnnotations(feed.annotationItems)
  const catalog = Effect.runSync(loadLayers("", { url: "feed", entries: [], annotations }))
  for (const p of golden.previews) {
    matches(p.repo, await resultOf(previewRepository(client, catalog, p.repo, MACHINE)), p.preview)
    const info = await resultOf(client.modelInfo(p.repo))
    const sha = Result.isSuccess(info) ? info.success.sha : ""
    expect(plain(catalogNotes(catalog, p.repo, sha)), p.repo).toEqual(p.notes)
  }
  expect(missing).toEqual([])
})

/** A repository as the Hub described it, with fewer files. */
const repository = (id: string): ModelInfo => Result.getOrThrow(parseModelInfo(repositories.find((r) => r.id === id)))
const defaultEntry = (id: string) =>
  Result.getOrThrow(generateEntry(builtInCatalog(), repository(id), { repo: id, selector: "" }, ""))

test("a speculative decoding helper is never offered as the model", () => {
  const { files, default: picked } = Result.getOrThrow(entryChoices(repository("ggml-org/gpt-oss-20b-GGUF")))
  expect([files.length, picked?.path]).toEqual([1, "gpt-oss-20b-MXFP4.gguf"])
  const helpers = ["MTP/dflash-Qwen4-35B-A3B-Q8_0", "V4-DSpark-Drafter-Q2_K", "Qwen3.5-4B-Eagle3-Live-Trans-v1-Q4_K_M"]
  const models = ["Eagle2-9B-Q4_K_M", "eagle-3b-preview.Q4_K_M", "Medusa-1.1-L2-7B.Q4_K_M"]
  expect([...helpers, ...models].map((n) => auxiliaryGGUF(`${n}.gguf`))).toEqual([
    true,
    true,
    true,
    false,
    false,
    false
  ])
})

/** A repository with made-up checksums. files maps names to sizes. */
const described = (
  id: string,
  gguf: object,
  files: Record<string, number>,
  pipeline_tag = "text-generation",
  tags = [""]
) =>
  Result.getOrThrow(
    parseModelInfo({
      id,
      sha: "0".repeat(40),
      pipeline_tag,
      tags: ["gguf", ...tags],
      gguf,
      siblings: Object.entries(files).map(([rfilename, size]) => ({ rfilename, lfs: { sha256: "0".repeat(64), size } }))
    })
  )
const offered = (info: ModelInfo) => Result.map(entryChoices(info), ({ files }) => files.map((f) => f.path))

test("what the Hub says of a file tells a helper from a model named after one", () => {
  const eagle3 = { architecture: "eagle3", total: 350_099_200, totalFileSize: 336_157_216 }
  const helper = described("o/EAGLE3-gpt-oss-20b-GGUF", eagle3, {
    "EAGLE3-gpt-oss-20b.gguf": 336_157_216,
    "model.gguf": 713_569_696
  })
  const refused = entryChoices(helper)
  expect(Result.isFailure(refused) && refused.failure.message).toContain("has only GGUF files that look like helpers")
  const beside = { "Qwen3.8-27B-Q2.gguf": 9_000_000_000, "helper.gguf": 1_143_006_816 }
  const assistant = described(
    "o/gemma-4-E2B-it-assistant-GGUF",
    { architecture: "gemma4-assistant", total: 77_000_000 },
    { "gemma-4-E2B-it-assistant.F16.gguf": 171_000_000 }
  )
  expect(Result.isFailure(offered(assistant))).toBe(true)
  const both = described("o/Qwen3.8-27B-DFlash2", { architecture: "dflash", total: 1_924_000_000 }, beside)
  expect(offered(both)).toEqual(Result.succeed(["Qwen3.8-27B-Q2.gguf"]))
  // A model in three values a weight is smaller than its helper would be in 16 bits.
  const ternary = described(
    "o/Ternary-Bonsai-2-9B-gguf",
    { architecture: "dflash", total: 1_470_621_184, totalFileSize: 1_574_233_856 },
    { "Ternary-Bonsai-2-9B-DFlash2-Q8_0.gguf": 1_574_233_856, "Ternary-Bonsai-2-9B-Q2_0.gguf": 2_556_640_128 }
  )
  expect(offered(ternary)).toEqual(Result.succeed(["Ternary-Bonsai-2-9B-Q2_0.gguf"]))
  const named = described(
    "o/Signal-27B-DFlash2-Ultra",
    { architecture: "qwen35", total: 27_320_697_856 },
    {
      "Signal-27B-DFlash2-Ultra-NVFP4.gguf": 16_871_807_008,
      "Signal-27B-DFlash2-Ultra-draft-DFlash2-Q4_K_M.gguf": 1_143_006_816,
      "Signal-27B-DFlash2-Ultra-mmproj-BF16.gguf": 931_146_432
    }
  )
  expect(offered(named)).toEqual(Result.succeed(["Signal-27B-DFlash2-Ultra-NVFP4.gguf"]))
  const data = described("o/Tiny-Imatrix-GGUF", { architecture: "llama" }, { "Tiny-imatrix.gguf": 5_000_000 })
  expect(Result.isFailure(offered(data))).toBe(true)
})

test("a published fact about one of several models is not claimed of the others", () => {
  const gguf = { architecture: "ernie4_5" }
  const mixed = described("o/small", gguf, { "Bonsai-8B-Q1.gguf": 1e9, "ERNIE-4.5-0.3B-PT-Q4_0.gguf": 2e8 })
  const one = described("o/one", gguf, { "ERNIE-4.5-Q4_0.gguf": 2e8, "ernie-4.5-q8_0.gguf": 4e8 })
  const of = (info: ModelInfo) => describedModel(info, Result.getOrThrow(entryChoices(info)).files).architecture
  expect([of(mixed), of(one)]).toEqual(["", "ernie4_5"])
})

test.each([
  ["o/granite-embedding-107m-GGUF", "text-generation", 2, [], "embeddings"],
  ["o/E5-Mistral-7B-Instruct-Embedding-GGUF", "feature-extraction", undefined, ["conversational"], "embeddings"],
  ["o/Supra-Title-350M-GGUF", "feature-extraction", undefined, ["conversational"], "text-generation"],
  ["o/odd", "text-generation", "mean", [], "text-generation"],
  ["o/odd", "text-generation", 1.5, [], "text-generation"],
  ["o/odd", "text-generation", null, [], "text-generation"],
  ["o/jina-reranker-v1-tiny-en-GGUF", "", undefined, ["feature-extraction"], "reranker"],
  ["o/bge-v2-m3-GGUF", "feature-extraction", 4, [], "reranker"]
])("%s with pipeline %p and pooling %p is for %p %s", (id, pipeline, pooling_type, tags, use) => {
  const info = described(id, { architecture: "bert", pooling_type }, { "m-Q4_K_M.gguf": 1e8 }, pipeline, tags)
  const entry = generateEntry(builtInCatalog(), info, { repo: id, selector: "" }, "")
  if (use === "reranker") expect(Result.isFailure(entry) && entry.failure.message).toContain("a reranker")
  else expect(Result.getOrThrow(entry).spec).toMatchObject({ capabilities: [use] })
})

test("an any-to-any GGUF is a chat model with its projector", () => {
  const { spec, projector } = defaultEntry("ggml-org/gemma-4-12B-it-GGUF")
  expect(spec).toMatchObject({ capabilities: ["text-generation"], inputModalities: ["text", "image"] })
  expect(projector?.path).toStartWith("mmproj-")
  expect(likelyKind("any-to-any", ["transformers"], "org/omni", "transformers").kind).toBeNull()
})

test.each(["nomic-ai/nomic-embed-text-v1.5-GGUF", "CompendiumLabs/bge-small-en-v1.5-gguf"])(
  "%s is added for embeddings, not chat",
  (id) => {
    const { spec } = defaultEntry(id)
    expect(spec).toMatchObject({ capabilities: ["embeddings"], llmRuntime: { capability: "embedding-only" } })
  }
)

test.each([
  ["org/painter-sd15", [], 7e9, "Stable-Diffusion"],
  ["org/painter", ["base_model:finetune:stable-diffusion-v1-5/stable-diffusion-v1-5"], 7e9, "Stable-Diffusion"],
  ["org/painter", ["base_model:finetune:stabilityai/stable-diffusion-xl-base-1.0"], 7e9, "painter"],
  ["org/painter", [], 2e9, "Stable-Diffusion"]
])("the checkpoint %s with base %p and %d bytes is taken for the family %s", (id, tags, size, family) => {
  const info = described(id, {}, { "painter.safetensors": size }, "text-to-image", tags)
  expect(Result.getOrThrow(generateEntry(builtInCatalog(), info, { repo: id, selector: "" }, "")).spec).toMatchObject({
    kind: "image",
    family
  })
})

test("a .ckpt checkpoint is refused before it is downloaded", () => {
  const choices = entryChoices(repository("CompVis/stable-diffusion-v-1-4-original"))
  expect(Result.isFailure(choices) && choices.failure.message).toContain("LocalBase refuses .ckpt files")
})

test("a preview says which backend would be chosen, and warns when none would", () => {
  const registry = B.loadSync("")
  const { spec } = defaultEntry("ggml-org/gpt-oss-20b-GGUF")
  const on = (os: string, architecture: string) => {
    const install = Object.fromEntries(registry.all().map((d) => [d.id, B.INSTALLABLE]))
    const host = B.host({ os, arch: "arm64", accelerators: ["metal", "cpu"], install })
    return startOf({ registry, host }, spec, { architecture })
  }
  expect(on("darwin", "qwen3")).toMatchObject({ backendId: "llama.cpp-metal", tryBackendId: null, warn: false })
  const unlisted = on("darwin", "made-up")
  expect(unlisted).toMatchObject({ backendId: null, tryBackendId: "llama.cpp-metal" })
  expect(unlisted?.message).toContain("the made-up architecture isn't on its list")
  expect(on("plan9", "qwen3")).toMatchObject({ backendId: null, tryBackendId: null })
  expect(on("darwin", "")).toBeNull()
  const own = { ...registry.get("llama.cpp-metal")!, id: "mine", name: "Mine" }
  own.architectures = { ...own.architectures, supported: ["made-up"] }
  const all = [...registry.all(), own]
  const custom = {
    all: () => all,
    get: (id: string) => all.find((d) => d.id === id),
    routing: () => registry.routing()
  }
  const mine = B.host({ os: "darwin", arch: "arm64", accelerators: ["metal"], install: { mine: B.INSTALLED } })
  const byHand = startOf({ registry: custom as typeof registry, host: mine }, spec, { architecture: "made-up" })
  expect(byHand).toMatchObject({ backendId: null, tryBackendId: "mine", warn: true })
  expect(byHand?.message).toContain("but Mine should run it")
  const embedder = defaultEntry("CompendiumLabs/bge-small-en-v1.5-gguf").spec
  const host = B.host({
    os: "darwin",
    arch: "arm64",
    accelerators: ["metal"],
    install: { "llama.cpp-metal": B.INSTALLABLE }
  })
  const pooled = (poolingType?: number) => startOf({ registry, host }, embedder, { architecture: "bert", poolingType })
  expect([pooled(2)?.warn, pooled()?.warn]).toEqual([false, true])
  expect(pooled()?.message).toContain("no pooling type")
})

test("references, quantizations and licences are read as recorded", () => {
  for (const { value, result } of golden.references) {
    matches(value, Result.map(parseReference(value), referenceJson), result)
  }
  for (const { path, quant, ...ids } of golden.quants) {
    const [llm, stt, image] = (["llm", "stt", "image"] as const).map((kind) => modelIdFor(path, kind))
    expect({ quant: orNull(quantOf(path)), llm, stt, image } as unknown, path).toEqual({ quant, ...ids })
  }
  for (const { license, status } of golden.licenses) expect(commercialStatus(license ?? "")).toBe(status)
})

test.each(["noslash", "org/repo/extra", "org/..", "../repo", "org/repo?x=1", "org/repo#x", "/repo", "org/"])(
  "an answer naming the repository %p is refused",
  async (id) => {
    const { url } = serveLocal(() => Response.json({ id, sha: "0".repeat(40) }))
    const refused = await failureOf(new Client({ root: tempDir(), endpoint: url }).modelInfo("org/repo"))
    expect(refused).toBeInstanceOf(HubError)
    expect(refused?.message).toContain("model information for org/repo that LocalBase does not understand")
  }
)

test("a renamed repository keeps its new name", async () => {
  const { url } = serveLocal(() => Response.json({ id: "org/new", sha: "0".repeat(40) }))
  expect((await run(new Client({ root: tempDir(), endpoint: url }).modelInfo("org/old"))).id).toBe("org/new")
})

test("a redirect to another host is refused before it is reached", async () => {
  let reached = 0
  const away = serveLocal(() => (reached++, new Response("")))
  const Location = `http://localhost:${away.port}/x`
  const { url } = serveLocal((request) =>
    request.url.endsWith("/moved") ? new Response(null, { status: 302, headers: { Location } }) : new Response("{}")
  )
  const client = new Client({ root: tempDir(), endpoint: url, token: "hf_secret" })
  expect((await failureOf(client.getJSON(`${url}/moved`, "look")))?.message).toContain("refusing to connect")
  expect(reached).toBe(0)
  expect(await failureOf(client.getJSON(`${url}/ok`, "look"))).toBeUndefined()
})

test("a link planted in the response cache is refused, and the log leaves out the body", async () => {
  const [root, url, own] = [cachingRoot(), "https://huggingface.co/api/models/x", join(tempDir(), "own")]
  fs.mkdirSync(dirname(cachePath(root, url)), { recursive: true, mode: 0o700 })
  fs.writeFileSync(own, "mine")
  fs.symlinkSync(own, cachePath(root, url))
  const logs = capture()
  await run(new Client({ root }).writeCache(url, '"private body"', Date.now()).pipe(Effect.provide(logs.layer)))
  expect(logs.events("root.write-refused")).toHaveLength(1)
  expect(JSON.stringify(logs.records)).toContain("symbolic link")
  expect(JSON.stringify(logs.records)).not.toContain("private body")
  expect(fs.readFileSync(own, "utf8")).toBe("mine")
})

test("a fresh answer is cached, and a stale one stands in when the Hub fails", async () => {
  const good = () => new Response('{"n":1}')
  const down = () => new Response("down", { status: 503 })
  const cutOff = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start: (c) => {
          c.enqueue(new TextEncoder().encode('{"n":'))
          c.error(new Error("connection reset by peer"))
        }
      })
    )
  let [now, asked, answer] = [1_000_000, 0, good]
  const fetch = Object.assign(async () => (asked++, answer()), { preconnect: globalThis.fetch.preconnect })
  const client = new Client({ root: cachingRoot(), endpoint: "https://hub.test", fetch, now: () => now })
  const get = client.getJSON("https://hub.test/a", "look")
  expect(await run(get)).toEqual({ body: { n: 1 }, cached: false })
  expect([await run(get), asked]).toEqual([{ body: { n: 1 }, cached: true }, 1])
  now += 11 * 60_000
  for (answer of [down, cutOff]) expect(await run(get)).toEqual({ body: { n: 1 }, cached: true })
  expect(asked).toBe(3)
  answer = () => new Response(null, { status: 429 })
  expect((await failureOf(get))?.code).toBe("hub_rate_limited")
})

test.each([
  ["https://huggingface.co/org/Model-GGUF", { repo: "org/Model-GGUF", selector: "" }],
  ["huggingface.co/org/Model-GGUF/tree/main?x=1", { repo: "org/Model-GGUF", selector: "" }],
  [" https://hf.co/org/m/blob/main/dir/m%20Q4.gguf ", { repo: "org/m", selector: "dir/m Q4.gguf" }],
  ["https://huggingface.co/org/m/resolve/main/m.gguf?download=true", { repo: "org/m", selector: "m.gguf" }],
  ["hf:org/m:Q4_K_M", { repo: "org/m", selector: "Q4_K_M" }],
  ["org/m", { repo: "org/m", selector: "" }],
  ["qwen coder", undefined],
  ["https://example.com/org/m", undefined],
  ["https://huggingface.co/../m", undefined],
  ["", undefined]
])("a person who pastes %j means %j", (text, want) => {
  expect(pastedRepository(text)).toEqual(want)
})

test.each([
  ["sd1", 7e9, "Stable-Diffusion"],
  ["sdxl", 7e9, "Stable-Diffusion-XL"],
  ["refiner", 7e9, "Art"],
  ["refiner", 2.9e9, "Art"]
] as const)(
  "a picture model's family is read from the start of its file: %s, %d bytes",
  async (architecture, size, family) => {
    const asked: Array<string | null> = []
    const sha256 = "a".repeat(64)
    const { url } = serveLocal((request) => {
      if (new URL(request.url).pathname === "/api/models/org/Art") {
        const siblings = [{ rfilename: "art v1.safetensors", size, lfs: { sha256, size } }]
        return Response.json({ id: "org/Art", sha: "b".repeat(40), pipeline_tag: "text-to-image", siblings })
      }
      asked.push(new URL(request.url).pathname, request.headers.get("range"))
      return new Response(Buffer.from(safetensorsHeader(PICTURES[architecture])), { status: 206 })
    })
    const client = new Client({ root: tempDir(), endpoint: url })
    const { spec } = await run(resolveHubEntry(client, builtInCatalog(), "org/Art", "", ""))
    expect(asked).toEqual([`/org/Art/resolve/${"b".repeat(40)}/art%20v1.safetensors`, "bytes=0-4194303"])
    expect(spec["family"]).toBe(family)
  }
)

test.each([
  [7e9, "Art"],
  [2.9e9, "Stable-Diffusion"]
])("a picture model whose file can't be read is told by its size: %d bytes", async (size, family) => {
  const { url } = serveLocal((request) =>
    request.url.includes("/api/")
      ? Response.json({
          ...{ id: "org/Art", sha: "b".repeat(40), pipeline_tag: "text-to-image" },
          siblings: [{ rfilename: "art.safetensors", size, lfs: { sha256: "a".repeat(64), size } }]
        })
      : new Response(null, { status: 403 })
  )
  const client = new Client({ root: tempDir(), endpoint: url })
  const { spec } = await run(resolveHubEntry(client, builtInCatalog(), "org/Art", "", ""))
  expect(spec["family"]).toBe(family)
})

test("a search by the latest change asks for that order, and keeps it across an image search's pages", async () => {
  const asked: Array<string> = []
  const { url } = serveLocal((request) => {
    const { searchParams } = new URL(request.url)
    asked.push(searchParams.get("sort") ?? "")
    const first = searchParams.get("pipeline_tag") === "text-to-image"
    const [id, lastModified, downloads] = first ? ["org/old", "2026-01-02", 9] : ["org/flux1-dev", "2026-10-02", 1]
    return Response.json([{ id, lastModified, downloads, pipeline_tag: "text-to-image", tags: ["gguf"] }])
  })
  const client = new Client({ root: tempDir(), endpoint: url })
  const repos = async (sort?: "updated") =>
    (await run(client.search("image", "flux", 20, sort))).hits.map((h) => h.repo)
  expect(await repos("updated")).toEqual(["org/flux1-dev", "org/old"])
  expect(new Set(asked)).toEqual(new Set(["lastModified"]))
  expect(await repos()).toEqual(["org/old", "org/flux1-dev"])
})
