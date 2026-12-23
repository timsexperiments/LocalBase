// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What is installed, which models can chat, imported definitions, and which files a model needs. */
import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import * as fs from "node:fs"
import { basename, join } from "node:path"
import { importedDir } from "../../src/acquire/acquire.ts"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { isDecision, isEmbedding } from "../../src/catalog/spec.ts"
import { INSTALLED, loadSync, MISSING, newHost, recommend } from "../../src/backends/backends.ts"
import { chatCandidates, installedBytes } from "../../src/library/chatCandidates.ts"
import { safeFile } from "../../src/library/files.ts"
import { installedModels, looseModelFile } from "../../src/library/installed.ts"
import { installState, predates } from "../../src/library/library.ts"
import { model as install } from "../../src/install/install.ts"
import { fromSpec } from "../../src/models/fromSpec.ts"
import { decodeModel, marshalModel, model, variantById } from "../../src/models/model.ts"
import { NotInstalledError } from "../../src/runtime/errors.ts"
import { Service, serviceDeps } from "../../src/runtime/service.ts"
import { emptyConfig } from "../../src/store/config.ts"
import { failureOf } from "../effects.ts"
import { unified } from "../memory/memorytest.ts"
import { afterTest } from "../tempDirs.ts"
import { addImport, newTestLibrary, onlyVariant, placeImport, run, tempDir } from "./helpers.ts"

/** Files of these sizes in dir, without using the disk. */
const sparse = (dir: string, files: ReadonlyArray<readonly [name: string, bytes: number]>) => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const [name, bytes] of files) {
    fs.writeFileSync(join(dir, name), "")
    fs.truncateSync(join(dir, name), bytes)
  }
}

const files = (...named: ReadonlyArray<readonly [string, number]>) => ({
  artifacts: named.map(([filename, expectedSizeBytes]) => ({
    ...{ filename, expectedSizeBytes, sourcePath: "", sha256: "", role: "primary" as const }
  }))
})

test.each([
  ["all its files", files(["a.gguf", 4], ["b.gguf", 0]), 6],
  ["a file of the wrong size", files(["a.gguf", 5]), 0],
  ["a file missing", files(["a.gguf", 0], ["c.gguf", 0]), 0],
  ["only empty files", files(["zero.gguf", 0]), 0],
  ["no files", files(), 0],
  ["a directory for a file", files([".", 0]), 0]
])("a model with %s is installed at its size, or not at all", (_, spec, bytes) => {
  const dir = tempDir()
  sparse(dir, [
    ["a.gguf", 4],
    ["b.gguf", 2],
    ["zero.gguf", 0]
  ])
  expect(installedBytes(dir, spec)).toBe(bytes)
})

test("a file reached through a link, or outside the root, is not a model's", () => {
  const outside = tempDir()
  sparse(outside, [["model.gguf", 1]])
  const root = tempDir()
  sparse(join(root, "models"), [["model.gguf", 1]])
  fs.symlinkSync(outside, join(root, "linked"))
  fs.symlinkSync(join(root, "models", "model.gguf"), join(root, "models", "link.gguf"))
  const found = (path: string) => {
    const checked = safeFile(root, join(root, path))
    return Result.isFailure(checked) ? "refused" : checked.success?.size
  }
  expect(found("models/model.gguf")).toBe(1)
  expect(found("models/missing.gguf")).toBeUndefined()
  for (const path of ["linked/model.gguf", "models/link.gguf", "models", "..", `../${basename(outside)}/model.gguf`]) {
    expect(found(path), path).toBe("refused")
  }
})

test("loose model files leave out hidden files, folders and other files", () => {
  const dir = tempDir()
  for (const name of ["my.gguf", "w.safetensors", ".partial.gguf", ".checksums.json", "notes.txt"]) {
    fs.writeFileSync(join(dir, name), "x")
  }
  for (const name of [".parts-my.gguf", "folder.gguf"]) fs.mkdirSync(join(dir, name))
  fs.symlinkSync(join(dir, "my.gguf"), join(dir, "linked.gguf"))
  const loose = fs.readdirSync(dir).filter((name) => looseModelFile(dir, name))
  expect(loose.sort()).toEqual(["linked.gguf", "my.gguf", "w.safetensors"])
})

test("installed models are the complete installs, the imports and the loose files of a kind", async () => {
  const l = await newTestLibrary()
  const spec = l.catalog.all().find((s) => s.kind === "stt")!
  sparse(l.root.modelsDir("stt"), [
    ...spec.artifacts.map((a) => [a.filename, a.expectedSizeBytes] as const),
    ["mine.bin", 1]
  ])
  await addImport(l, "hub", "embeddings", { kind: "huggingface", repo: "org/repo", revision: "abc" }, true)
  await addImport(l, "link", "chat", { kind: "url", url: "https://example.com/m.gguf?token=secret" }, false)
  await addImport(l, "local", "decision", { kind: "local", path: "/models/m.gguf" }, false)
  const list = async (...kinds: Array<string>): Promise<unknown> =>
    run(installedModels(l.root, l.catalog, l.store, kinds))
  const stt = [
    { id: spec.modelId, kind: "stt", source: "catalog", complete: true },
    { id: "mine.bin", kind: "stt", source: "file", complete: true }
  ].sort((a, b) => (a.id < b.id ? -1 : 1))
  const llm = [
    { id: "hub", kind: "llm", source: "import", from: "hf:org/repo@abc", complete: true },
    { id: "link", kind: "llm", source: "import", from: "https://example.com/m.gguf?token=REDACTED", complete: false },
    { id: "local", kind: "llm", source: "import", from: "/models/m.gguf", complete: false }
  ]
  expect(await list("stt")).toEqual(stt)
  expect(await list("stt", "llm")).toEqual([...llm, ...stt])
  expect(await list("tts")).toEqual([])
})

test("chat candidates are the selected and active chat models, then chat imports, each once", async () => {
  const l = await newTestLibrary()
  const llms = l.catalog.all().filter((s) => s.kind === "llm")
  const [chat, other] = llms.filter((s) => !isEmbedding(s) && !isDecision(s))
  const embedding = llms.find(isEmbedding)!
  const dir = l.root.modelsDir("llm")
  sparse(
    dir,
    chat!.artifacts.map((a) => [a.filename, a.expectedSizeBytes])
  )
  for (const [id, task] of [
    ["ready", "chat"],
    ["embeds", "embeddings"],
    [chat!.modelId, "chat"]
  ] as const) {
    const imported = model({ id, tasks: [task], variants: onlyVariant, origin: "import" })
    await run(l.store.saveImportedModel(id, marshalModel(imported)))
    placeImport(l, id)
  }
  const candidates = async (selected: Array<string>, library: typeof l | undefined) => {
    const config = { ...emptyConfig(), active: { llm: chat!.modelId }, selected: { llm: selected } }
    const found = await run(chatCandidates(config, l.catalog, dir, library))
    for (const c of found) expect(c.spec === undefined, c.id).toBe(c.entry !== undefined)
    return found.map((c) => [c.id, c.ready])
  }
  const catalogOnly = [
    [other!.modelId, false],
    [chat!.modelId, true]
  ]
  const selected = [other!.modelId, chat!.modelId, embedding.modelId]
  expect(await candidates(selected, l)).toEqual([...catalogOnly, ["ready", true]])
  expect(await candidates(selected, undefined)).toEqual(catalogOnly)
  expect(await candidates([], undefined)).toEqual([[chat!.modelId, true]])
})

test("an added definition is an import; deleting it takes its files too", async () => {
  const l = await newTestLibrary()
  const added = await run(l.addDefinition(model({ id: "added.model", name: "Added", origin: "elsewhere" })))
  expect(added.origin).toBe("import")
  const row = await run(l.store.importedModelById("added.model"))
  expect(decodeModel(row!.definition)).toMatchObject({ model: { name: "Added", origin: "import" } })
  placeImport(l, "added.model")
  const dir = importedDir(l.root.dir, "added.model")
  await run(l.deleteImported({ model: added, dir, imported: true, spec: undefined }))
  expect(await run(l.store.importedModelById("added.model"))).toBeUndefined()
  expect(fs.existsSync(dir)).toBe(false)
})

describe("Kokoro, whose own files no backend runs,", () => {
  const MODEL = "kokoro-82m-v1.0-q8"
  const voice = async () => {
    const l = await newTestLibrary()
    await run(l.setBackend(MODEL, "crispasr-cpu", ""))
    return { l, spec: l.catalog.byId(MODEL)! }
  }

  test("is installed by fetching what its backend loads", async () => {
    const asked: Array<string> = []
    const refuse = async (url: unknown) => (asked.push(String(url)), new Response(null, { status: 404 }))
    const { l, spec } = await voice()
    expect(await failureOf(install(spec, l.root.modelsDir("tts"), { fetch: refuse }))).toBeDefined()
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatch(/^https:\/\/huggingface\.co\/cstr\/kokoro-82m-GGUF\/resolve\/\w{40}\/kokoro-82m-f16\.gguf/)
  })

  test("runs once those files are here", async () => {
    const { l, spec } = await voice()
    const deps = serviceDeps({
      ...{ modality: "tts", kind: "tts", catalog: l.catalog, memory: unified(50).c, gate: l.gateFor("speech") },
      ...{ modelsDir: l.root.modelsDir("tts"), config: () => ({ ...emptyConfig(), selected: { tts: [MODEL] } }) }
    })
    const service = await run(Service.make(deps))
    afterTest(() => run(service.close()))
    const missing = async () => (await run(service.previewAdmission(MODEL, false))).missing
    expect(await missing()).toBeInstanceOf(NotInstalledError)
    sparse(
      l.root.modelsDir("tts"),
      spec.artifacts.map((a) => [a.filename, a.expectedSizeBytes])
    )
    expect(await missing()).toBeUndefined()
    const { variant } = (await run(l.gateFor("speech")(MODEL))).target!
    expect(variant!.artifacts.map((a) => a.filename)).toEqual(spec.artifacts.map((a) => a.filename))
  })
})

test("every built-in model installs files that a Mac's backends run", () => {
  const registry = loadSync("")
  const mac = newHost(
    ["metal", "cpu"],
    registry,
    () => INSTALLED,
    () => true,
    { os: "darwin", arch: "arm64" }
  )
  for (const spec of builtInCatalog().all()) {
    const m = fromSpec(spec)
    const { backendId, variantId } = recommend(registry, m, mac)
    expect([spec.modelId, backendId !== ""]).toEqual([spec.modelId, spec.modelId !== "wan2.2-s2v-14b-fp8"])
    const files = variantById(m, variantId || "default")!.artifacts.map((a) => a.filename)
    expect(files).toEqual(spec.artifacts.map((a) => a.filename))
  }
})

test("a backend is installed when the person has their own program for it, and only if it runs", () => {
  const cpu = loadSync("").get("llama.cpp-cpu")!
  const here = { ...cpu, platforms: [{ os: "*", arch: "*", accelerator: "cpu" }] }
  const state = (path: string) => installState(tempDir(), { "llama-server": path })(here)
  expect([state(process.execPath), state("/nonexistent")]).toEqual([INSTALLED, MISSING])
})

test("a backend waits for the first runtime release that can run it", () => {
  const [cpu, vulkan] = ["whisper.cpp-cpu", "whisper.cpp-vulkan"].map((id) => loadSync("").get(id)!)
  expect(["whisper-v0.0.2", "whisper-v0.0.3", "whisper-v0.1.0"].map((tag) => predates(cpu!, tag))).toEqual([
    true,
    false,
    false
  ])
  expect(predates(vulkan!, "whisper-v0.0.2")).toBe(false)
})
