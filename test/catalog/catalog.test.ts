// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The catalog: its built-in entries, a person's own files, entries from a feed, and what an entry says. */
import { describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { BUILT_IN_FILES, builtInEntries } from "../../src/catalog/builtin.ts"
import { builtInCatalog, type Catalog, loadLayers } from "../../src/catalog/catalog.ts"
import { bytesToCome, downloadUrl, installation } from "../../src/catalog/download.ts"
import * as S from "../../src/catalog/spec.ts"
import { pipelineTemplate } from "../../src/catalog/templates.ts"
import { writeUserEntry } from "../../src/catalog/user.ts"
import { IMAGE_LORA_BASES, IMAGE_PIPELINES } from "../../src/hub/classify.ts"
import { failureOf, run } from "../effects.ts"
import { REPO } from "../fixture.ts"
import { tempDir } from "../tempDirs.ts"

const CLEF = "clef-flash-q4_k_m"
const EMBEDDING = "qwen3-embedding-0.6b-q8_0"
const builtIn = builtInCatalog()
const clef = builtIn.byId(CLEF)!

const json = (value: unknown) => JSON.stringify(value)

test("the built-in entries are the data files, in order, and each decodes and encodes whole", () => {
  const files = BUILT_IN_FILES.map((name) => fs.readFileSync(join(REPO, "assets/catalog", name), "utf8"))
  expect(builtInEntries().map(json)).toEqual(files.map((text) => json(JSON.parse(text))))
  for (const raw of builtInEntries()) {
    const spec = Result.getOrThrow(S.decodeStrict(raw))
    const encoded = S.specJson(spec)
    expect(Object.keys(encoded)).toEqual(S.SPEC_KEY_ORDER.filter((key) => key in encoded))
    expect(Result.getOrThrow(S.decodeStrict(encoded))).toEqual(spec)
  }
  expect(builtIn.diagnostics).toEqual([])
  expect([S.isDecision(clef), S.qualified(clef), S.isEmbedding(builtIn.byId(EMBEDDING)!)]).toEqual([true, true, true])
})

test.each(["../escape", "/tmp/escape", "a..b", ".hidden", ""])(
  "an entry is not written for the id %j, which names no file of its own",
  async (modelId) => {
    const root = tempDir()
    const entry = { ...builtInEntries().find((e) => e["modelId"] === EMBEDDING)!, modelId }
    expect(await failureOf(writeUserEntry(root, entry))).toBeDefined()
    expect(fs.readdirSync(root)).toEqual([])
  }
)

test("every pipeline template the Hub names is a catalog entry", () => {
  for (const { template } of [...Object.values(IMAGE_PIPELINES), ...Object.values(IMAGE_LORA_BASES)]) {
    expect(pipelineTemplate(builtIn, template)?.modelId).toBe(template)
  }
})

describe("a person's own files", () => {
  /** The catalog with these files in the person's directory, and what it says about each. */
  const withFiles = (files: Readonly<Record<string, unknown>>) => {
    const dir = tempDir()
    for (const [name, body] of Object.entries(files)) {
      fs.writeFileSync(join(dir, name), typeof body === "string" ? body : json(body), { mode: 0o600 })
    }
    const catalog = Effect.runSync(loadLayers(dir))
    const told = catalog.diagnostics.map((d) => [d.path.slice(dir.length + 1), d.modelId, d.message])
    return { dir, catalog, told }
  }
  const embedding = builtInEntries().find((e) => e["modelId"] === EMBEDDING)!

  test.each<[string, Record<string, unknown>, Partial<S.Spec>]>([
    ["a note keeps it qualified", { modelId: CLEF, notes: "mine" }, { trust: "qualified", patchedFields: ["notes"] }],
    [
      "a launch setting makes it modified",
      { modelId: EMBEDDING, contextWindowTokens: 4096 },
      { trust: "modified", tier: "user", origin: "built-in", contextWindowTokens: 4096 }
    ],
    [
      "a whole entry with the same files keeps it qualified",
      { ...embedding, notes: "mine", contextWindowTokens: 4096 },
      { trust: "qualified", tier: "built-in" }
    ],
    [
      "a whole entry of another revision makes it modified",
      { ...embedding, repositoryRevision: "0".repeat(40) },
      { trust: "modified", tier: "user" }
    ],
    ["a new entry is theirs", { ...embedding, modelId: "mine" }, { trust: "user", tier: "user", origin: "user" }]
  ])("%s", (_, entry, expected) => {
    const { catalog, told } = withFiles({ "a.json": entry })
    expect(told).toEqual([])
    expect(catalog.byId(String(entry["modelId"]))).toMatchObject(expected)
  })

  test("that can't be used are told, and the rest load", () => {
    const own = { ...embedding, modelId: "mine" }
    const { dir, catalog, told } = withFiles({
      "1.json": own,
      "2.json": own,
      "3.json": { modelId: CLEF, storageGb: "big" },
      "4.json": [1],
      "5.json": { modelId: "" },
      "6.json": { modelId: CLEF, bogus: 1 },
      "7.json": "x".repeat((1 << 20) + 1),
      "8.txt": "ignored"
    })
    expect(told).toEqual([
      ["7.json", "", "Skipped: larger than 1 MiB."],
      ["2.json", "mine", `Duplicate entry for "mine"; ${join(dir, "1.json")} wins.`],
      ["3.json", CLEF, "The patched entry is invalid: storageGb: Expected number"],
      ["4.json", "", "The file must contain one JSON object (a model spec)."],
      ["5.json", "", 'The entry needs a non-empty "modelId".'],
      ["6.json", CLEF, "Unknown field(s): bogus."]
    ])
    expect(catalog.models.at(-1)?.modelId).toBe("mine")
    expect(withFiles({ "a.json": "not json" }).told[0]?.[2]).toStartWith("Skipped: invalid JSON (")
    fs.mkdirSync(join(dir, "9.json"))
    const [first] = Effect.runSync(loadLayers(dir)).diagnostics.filter((d) => d.path.endsWith("9.json"))
    expect(first?.message).toBe("Skipped: not a regular file.")
  })

  test("are none when their directory is missing or a file", () => {
    const file = join(tempDir(), "file")
    fs.writeFileSync(file, "")
    for (const dir of [file, join(tempDir(), "missing")]) {
      expect(Effect.runSync(loadLayers(dir))).toMatchObject({ models: builtIn.models, diagnostics: [] })
    }
  })

  test("take effect in the catalog in use when it is replaced", () => {
    const inUse = builtInCatalog()
    inUse.replace(withFiles({ "a.json": { ...embedding, modelId: "added" } }).catalog)
    expect(inUse.byId("added")).toBeDefined()
    expect(inUse.all()).toHaveLength(inUse.models.length)
  })
})

describe("an entry from a feed", () => {
  const [C, D] = ["c".repeat(64), "d".repeat(64)]
  const { artifacts } = builtIn.models.find((m) => m.kind === "stt")!
  const taken = artifacts[0]!

  type Entry = Record<string, unknown> & { readonly modelId: string }

  /** A community speech model: its main file and checksum, and the names of its other files. */
  const community = (modelId: string, filename: string, sha256: string, ...others: ReadonlyArray<string>): Entry => {
    const file = (name: string, sum: string, role: string) => ({
      ...{ sourcePath: name, filename: name, expectedSizeBytes: 4096, sha256: sum, role }
    })
    return {
      ...builtInEntries().find((e) => e["kind"] === "stt"),
      ...{ modelId, source: "https://huggingface.co/community/tiny" },
      artifacts: [file(filename, sha256, "primary"), ...others.map((name) => file(name, D, "supplementary"))]
    }
  }

  const fromFeed = (...entries: ReadonlyArray<unknown>): Catalog =>
    Effect.runSync(loadLayers("", { url: "feed", entries, annotations: [] }))

  test.each<[string, ReadonlyArray<Entry>, ReadonlyArray<string>]>([
    ["another model's file name", [community("a", taken.filename, C)], []],
    ["another model's file name in capitals", [community("a", taken.filename.toUpperCase(), C)], []],
    ["another model's file name and no checksum", [community("a", taken.filename, "")], []],
    ["another model's name for its second file", [community("a", "own.bin", C, taken.filename)], []],
    ["the very same file", [community("a", taken.filename, taken.sha256)], ["a"]],
    ["another model's file name, of another kind", [{ ...community("a", taken.filename, C), kind: "tts" }], ["a"]],
    ["its own files", [community("a", "own.bin", C, "more.bin")], ["a"]],
    ["an earlier entry's file name", [community("a", "x.bin", C), community("b", "x.bin", D)], ["a"]],
    [
      "an earlier entry's name, neither with a checksum",
      [community("a", "x.bin", ""), community("b", "x.bin", "")],
      ["a"]
    ],
    ["a refused entry's file name", [community("a", "x.bin", C, taken.filename), community("b", "x.bin", D)], ["b"]]
  ])("with %s is taken only if it replaces no file", (_, entries, kept) => {
    const catalog = fromFeed(...entries)
    expect(["a", "b"].filter((id) => catalog.byId(id) !== undefined)).toEqual([...kept])
    expect(catalog.models).toHaveLength(builtIn.models.length + kept.length)
    const refused = entries.map((e) => e.modelId).filter((id) => !kept.includes(id))
    expect(catalog.diagnostics.map((d) => d.modelId)).toEqual(refused)
    for (const d of catalog.diagnostics) {
      expect(d.message).toMatch(/^Skipped: its file ".*" would replace the one .* uses\.$/)
    }
  })

  test("that can't be used is told by its place, and one that can is a community model", () => {
    const ok = community("ok", "ok.bin", C)
    const bad = { ...community("bad", "bad.bin", C), storageGb: "x" }
    const catalog = fromFeed([1], { modelId: 7 }, { ...ok, extra: 1 }, ok, ok, bad)
    expect(catalog.diagnostics.map((d) => [d.tier, d.path, d.modelId, d.message])).toEqual([
      ["remote", "feed#models[0]", "", "The file must contain one JSON object (a model spec)."],
      ["remote", "feed#models[1]", "", 'The entry needs a non-empty "modelId".'],
      ["remote", "feed#models[2]", "ok", "Unknown field(s): extra."],
      ["remote", "feed#models[4]", "ok", 'Duplicate entry for "ok"; feed#models[3] wins.'],
      ["remote", "feed#models[5]", "bad", "The entry is invalid: storageGb: Expected number"]
    ])
    expect(catalog.byId("ok")?.trust).toBe("community")
  })
})

describe("decoding an entry", () => {
  const primary = { sourcePath: "a", filename: "a", role: "primary" }
  const supplementary = { filename: "a", role: "supplementary" }
  const minimal = {
    ...{ modelId: "x", kind: "llm", artifacts: [primary], inputModalities: ["text"], outputModalities: ["text"] }
  }

  const video = { qualification: { generation: {}, launchOptions: {} } }

  test.each<[Record<string, unknown>, string]>([
    [{ artifacts: [{ expectedSizeBytes: 1.5 }] }, "artifacts.0.expectedSizeBytes:"],
    [{ capabilities: [1] }, "capabilities.0:"],
    [{ llmRuntime: [] }, "llmRuntime:"],
    [{ imageRuntime: { artifacts: {}, generation: { steps: true } } }, "imageRuntime.generation.steps:"],
    [{ artifacts: [{ bogus: 1 }] }, "artifacts.0.bogus: unknown field"],
    [{ Notes: "a" }, "Notes: unknown field"],
    [{ modelId: "" }, "modelId is required"],
    [{ kind: "audio" }, 'kind "audio" is invalid'],
    [{ artifacts: [] }, "artifacts must not be empty"],
    [{ inputModalities: [] }, "modalities must not be empty"],
    [{ artifacts: [{ ...primary, filename: "../a" }] }, 'artifact filename "../a" is unsafe'],
    [{ artifacts: [{ ...primary, filename: "a:b" }] }, 'artifact filename "a:b" is unsafe'],
    [{ ttsRuntime: { voices: [{ name: "v", artifactFilename: "../v" }] } }, 'artifact filename "../v" is unsafe'],
    [{ imageLaunchOptions: { lora: { artifactFilename: "..\\l" } } }, 'artifact filename "..\\\\l" is unsafe'],
    [{ imageRuntime: { artifacts: { vae: "/v" }, generation: {} } }, 'artifact filename "/v" is unsafe'],
    [
      { videoRuntime: { ...video, artifacts: { decoder: { artifactFilename: "../d" } } } },
      'artifact filename "../d" is unsafe'
    ],
    [{ artifacts: [primary, supplementary] }, "artifact filenames must be unique"],
    [{ artifacts: [primary, { ...supplementary, filename: "A" }] }, "artifact filenames must be unique"],
    [{ artifacts: [supplementary] }, "exactly one primary artifact is required"]
  ])("with %j says what is wrong", (fields, problem) => {
    const read = S.decodeSpec(json({ ...minimal, ...fields }))
    expect(Result.isFailure(read) && read.failure.message).toStartWith(problem)
  })

  test("fills in what is left out, and leaves it out again", () => {
    const capabilities = ["tool-calling", { id: "reasoning", source: "probe" }]
    const spec = Result.getOrThrow(S.decodeSpec(json({ ...minimal, capabilities })))
    expect(spec.capabilities).toEqual([
      { id: "tool-calling", source: "declared" },
      { id: "reasoning", source: "probe" }
    ])
    expect([spec.qualificationState, S.hasCapability(spec, "reasoning")]).toEqual(["qualified", true])
    expect(S.specJson(spec)).not.toContainKeys(["displayName", "llmRuntime"])
  })
})

test("an entry's name, files and sizes", () => {
  const [weights, projector] = ["Clef-Flash-Q4_K_M.gguf", "mmproj-Clef-Flash-Q8_0.gguf"]
  expect([S.name(clef), S.name({ ...clef, displayName: "" })]).toEqual(["Clef Flash", "Clef"])
  expect([S.primary(clef)?.filename, S.projector(clef)?.filename]).toEqual([weights, projector])
  expect(S.projector({ ...clef, kind: "stt" })).toBeUndefined()
  expect(S.totalArtifactBytes(clef)).toBe(6_486_448_288 + 624_229_728)
  expect([S.artifactSize(clef, projector), S.artifactSize(clef, "nope")]).toEqual([624_229_728, 0])
})

test("an installation counts what is here, and what is still needed", async () => {
  const [a, b] = clef.artifacts
  const files = [
    { ...a!, filename: "a", expectedSizeBytes: 100 },
    { ...b!, filename: "b", expectedSizeBytes: 50 }
  ]
  const spec = { ...clef, artifacts: files }
  const dir = tempDir()
  const state = async () => ({ ...(await run(installation(spec, dir))), needed: bytesToCome(spec, dir) })
  expect(await state()).toEqual({ complete: false, bytes: 0, needed: 150 })
  fs.writeFileSync(join(dir, "a"), Buffer.alloc(100))
  fs.writeFileSync(join(dir, "b.partial"), Buffer.alloc(20))
  expect(await state()).toEqual({ complete: false, bytes: 100, needed: 30 })
  fs.writeFileSync(join(dir, "b"), Buffer.alloc(50))
  expect(await state()).toEqual({ complete: true, bytes: 150, needed: 0 })
})

test.each([
  ["https://huggingface.co/org/repo/", undefined, "https://huggingface.co/org/repo/resolve/rev/dir/my file.bin"],
  ["https://github.com/org/repo", undefined, "https://raw.githubusercontent.com/org/repo/rev/dir/my%20file.bin"],
  ["https://git%68ub.com/org/repo", undefined, "https://git%68ub.com/org/repo/resolve/rev/dir/my file.bin"],
  [
    "https://huggingface.co/org/repo",
    { repositoryUrl: "https://huggingface.co/other/repo", revision: "pinned" },
    "https://huggingface.co/other/repo/resolve/pinned/dir/my file.bin"
  ]
])("a file of %s with its own source %j is downloaded from its revision", (source, own, url) => {
  const file = { ...clef.artifacts[0]!, sourcePath: "/dir/my file.bin", ...(own && { source: own }) }
  expect(downloadUrl({ ...clef, source, repositoryRevision: "rev" }, file)).toBe(url)
})

test("a video model is refused for itself, or for this computer", () => {
  const mac = { platform: "darwin", architecture: "arm64", accelerator: "apple-unified" }
  const nvidia = { platform: "linux", architecture: "x64", accelerator: "nvidia" }
  const { videoRuntime, ...video } = builtIn.models.find((m) => m.videoRuntime !== undefined)!
  const on = (...supportedTargets: Array<S.VideoTarget>) => ({
    ...video,
    videoRuntime: { ...videoRuntime!, supportedTargets }
  })
  expect(S.supportedVideoTargets()).toEqual(["darwin/arm64/apple-unified"])
  expect([on(nvidia), on(nvidia, mac)].map(S.videoRefusal)).toEqual([S.VIDEO_MODEL_REFUSAL, S.VIDEO_HOST_REFUSAL])
  expect(S.videoRefusalOn(on(nvidia), ["linux/x64/nvidia"])).not.toBe(S.VIDEO_MODEL_REFUSAL)
  expect([on(mac), on(nvidia), clef].map(S.videoRunsAnywhere)).toEqual([true, false, false])
})
