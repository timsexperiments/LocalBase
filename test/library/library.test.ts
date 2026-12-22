// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { importedDir } from "../../src/acquire/acquire.ts"
import { progress } from "../../src/acquire/plan.ts"
import { loadRoot } from "../../src/catalog/feed.ts"
import type { Artifact } from "../../src/catalog/spec.ts"
import { chatCandidates, installedBytes } from "../../src/library/chatCandidates.ts"
import { installedModels, looseModelFile } from "../../src/library/installed.ts"
import { marshalModel, model, variant, artifact, decodeModel } from "../../src/models/model.ts"
import { NotInstalledError } from "../../src/runtime/errors.ts"
import { emptyConfig } from "../../src/store/config.ts"
import { Controller } from "../../src/memory/controller.ts"
import { GIB } from "../../src/memory/estimate.ts"
import type { HostProvider } from "../../src/memory/host.ts"
import { Service, serviceDeps } from "../../src/runtime/service.ts"
import { isDecision, isEmbedding } from "../../src/catalog/spec.ts"
import { addImport, logs, newTestLibrary, run, serve, setEnv, sleep, tempDir } from "./helpers.ts"

const art = (filename: string, expectedSizeBytes = 0): Artifact => ({
  sourcePath: "",
  filename,
  expectedSizeBytes,
  sha256: "",
  role: "primary"
})

describe("installed", () => {
  // Installed means every file at its expected size; a file with no expected size counts at its size,
  // so a model whose files are all 0 bytes is not installed.
  test("installed bytes", () => {
    const dir = tempDir()
    fs.writeFileSync(join(dir, "a.gguf"), new Uint8Array(4))
    fs.writeFileSync(join(dir, "b.gguf"), new Uint8Array(2))
    fs.writeFileSync(join(dir, "zero.gguf"), new Uint8Array(0))
    const cases: Array<[string, ReadonlyArray<Artifact>, number]> = [
      ["all there", [art("a.gguf", 4), art("b.gguf")], 6],
      ["the wrong size", [art("a.gguf", 5)], 0],
      ["one missing", [art("a.gguf"), art("c.gguf")], 0],
      ["all 0 bytes", [art("zero.gguf")], 0],
      ["no files", [], 0],
      ["a directory, named", [art(".")], 0]
    ]
    for (const [name, artifacts, want] of cases) expect(installedBytes(dir, { artifacts }), name).toBe(want)
  })

  // `models list` shows model files placed in a models directory, never dot-prefixed staging (a
  // benchmark parts directory named like a GGUF, a hidden partial file) or directories.
  test("loose model files", () => {
    const dir = tempDir()
    for (const n of ["my-model.gguf", "weights.safetensors", ".hidden-partial.gguf", ".checksums.json", "notes.txt"]) {
      fs.writeFileSync(join(dir, n), "x")
    }
    fs.mkdirSync(join(dir, ".benchmark-parts-Qwen3.6-35B-A3B-UD-IQ4_NL_XL.gguf"))
    fs.mkdirSync(join(dir, "folder.gguf"))
    fs.symlinkSync(join(dir, "my-model.gguf"), join(dir, "linked.gguf"))
    const want = new Set(["my-model.gguf", "weights.safetensors", "linked.gguf"])
    for (const n of fs.readdirSync(dir)) expect(looseModelFile(dir, n), n).toBe(want.has(n))
  })

  test("complete installs, imports and loose files, by kind", async () => {
    const l = await newTestLibrary()
    const s = l.catalog.all().find((x) => x.kind === "stt")
    if (s === undefined) throw new Error("no stt model")
    const dir = l.root.modelsDir("stt")
    fs.mkdirSync(dir, { recursive: true })
    for (const a of s.artifacts) {
      const fd = fs.openSync(join(dir, a.filename), "w")
      fs.ftruncateSync(fd, a.expectedSizeBytes)
      fs.closeSync(fd)
    }
    fs.writeFileSync(join(dir, "mine.bin"), "x")
    await addImport(l, "hub", "embeddings", { kind: "huggingface", repo: "org/repo", revision: "abc" }, true)
    await addImport(l, "link", "chat", { kind: "url", url: "https://example.com/m.gguf?token=secret" }, false)
    await addImport(l, "local", "decision", { kind: "local", path: "/models/m.gguf" }, false)
    const list = (...kinds: Array<string>) => run(installedModels(l.root, l.catalog, l.store, kinds))
    const stt = [
      { id: s.modelId, kind: "stt", source: "catalog", complete: true },
      { id: "mine.bin", kind: "stt", source: "file", complete: true }
    ].sort((a, b) => (a.id < b.id ? -1 : 1))
    const imports = [
      { id: "hub", kind: "llm", source: "import", from: "hf:org/repo@abc", complete: true },
      { id: "link", kind: "llm", source: "import", from: "https://example.com/m.gguf?token=REDACTED", complete: false },
      { id: "local", kind: "llm", source: "import", from: "/models/m.gguf", complete: false }
    ]
    expect(await list("stt")).toEqual(stt as never)
    expect(await list("stt", "llm")).toEqual([...imports, ...stt] as never)
    expect(await list("tts")).toEqual([])
  })
})

describe("chat candidates", () => {
  // The configuration's selected then active LLMs, chat ones only, then chat imports; ready by their
  // files; each id once; no imports without a library.
  test("chat candidates", async () => {
    const l = await newTestLibrary()
    const cat = await run(loadRoot(l.root.dir))
    let chat = ""
    let other = ""
    let embedding = ""
    for (const s of cat.all()) {
      if (s.kind !== "llm") continue
      if (isEmbedding(s)) embedding ||= s.modelId
      else if (!isDecision(s)) {
        if (chat === "") chat = s.modelId
        else if (other === "") other = s.modelId
      }
    }
    expect(chat !== "" && other !== "").toBe(true)
    // chat is installed (sparse files at their expected sizes); other isn't.
    const llmDir = l.root.modelsDir("llm")
    fs.mkdirSync(llmDir, { recursive: true })
    for (const a of cat.byId(chat)?.artifacts ?? []) {
      const fd = fs.openSync(join(llmDir, a.filename), "w")
      fs.ftruncateSync(fd, a.expectedSizeBytes)
      fs.closeSync(fd)
    }
    const variants = [
      variant({ id: "q4", artifacts: [artifact({ filename: "w.gguf", role: "weights", required: true })] })
    ]
    for (const [id, task] of [
      ["imp-ready", "chat"],
      ["imp-embed", "embeddings"],
      [chat, "chat"]
    ] as const) {
      await run(l.store.saveImportedModel(id, marshalModel(model({ id, tasks: [task], variants, origin: "import" }))))
    }
    for (const id of ["imp-ready", chat]) {
      const d = importedDir(l.root.dir, id)
      fs.mkdirSync(d, { recursive: true })
      fs.writeFileSync(join(d, "w.gguf"), "GGUF")
    }
    const cfg = emptyConfig()
    cfg.selected["llm"] = embedding === "" ? [other, chat] : [other, chat, embedding]
    cfg.active["llm"] = chat
    const got = await run(chatCandidates(cfg, cat, llmDir, l))
    expect(got.map((c) => c.id)).toEqual([other, chat, "imp-ready"])
    for (const c of got) expect(c.spec === undefined, c.id).toBe(c.entry !== undefined)
    expect(got.map((c) => c.ready)).toEqual([false, true, true])
    const noLib = await run(chatCandidates(cfg, cat, llmDir, undefined))
    expect(noLib.map((c) => c.id)).toEqual([other, chat])
    cfg.selected["llm"] = []
    expect((await run(chatCandidates(cfg, cat, llmDir, undefined))).map((c) => c.id)).toEqual([chat])
  })
})

describe("definitions", () => {
  // An added definition is stored as an import; deleting an import takes its definition and its files.
  test("add and delete a definition", async () => {
    const l = await newTestLibrary()
    const added = await run(l.addDefinition(model({ id: "added.model", name: "Added", origin: "elsewhere" })))
    // what `imports add-definition` prints
    expect(added.origin).toBe("import")
    const row = await run(l.store.importedModelById("added.model"))
    const stored = decodeModel(row?.definition ?? "")
    expect("model" in stored && stored.model.origin === "import" && stored.model.name === "Added").toBe(true)
    const dir = join(tempDir(), "added.model")
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(join(dir, "weights.gguf"), "x")
    await run(l.deleteImported({ model: model({ id: "added.model" }), dir, imported: true, spec: undefined }))
    expect(await run(l.store.importedModelById("added.model"))).toBeUndefined()
    expect(fs.existsSync(dir)).toBe(false)
  })
})

// The one built-in model with a variant other than "default", chosen by hand so its files are missing.
const OTHER_MODEL = "kokoro-82m-v1.0-q8"
const OTHER_BACKEND = "crispasr-cpu"
const OTHER_VARIANT = "crispasr-f16"

describe("the gate", () => {
  // A library on a device that allows downloads, with that variant selected and its files missing. The
  // model source counts what it is asked for and has nothing to give.
  const missingVariant = async () => {
    let asked = 0
    setEnv(
      "HF_ENDPOINT",
      serve(() => {
        asked++
        return new Response("404 page not found\n", { status: 404 })
      })
    )
    const l = await newTestLibrary()
    l.installMissing = true
    await run(l.setBackend(OTHER_MODEL, OTHER_BACKEND, OTHER_VARIANT))
    return { l, asked: () => asked }
  }

  // Only a launch fetches what a model is missing. A question about the model gets its target and "not
  // installed", and downloads nothing, even on a device that allows downloads.
  test("a question downloads nothing", async () => {
    const { l, asked } = await missingVariant()
    const gate = l.gateFor("speech")
    const q = await run(gate(OTHER_MODEL, false))
    expect(q.missing).toBeInstanceOf(NotInstalledError)
    expect(q.target?.variant?.id).toBe(OTHER_VARIANT)
    expect(asked()).toBe(0)
    // The same call from a launch goes to the source.
    const launch = await run(gate(OTHER_MODEL, true))
    expect(launch.missing).toBeDefined()
    expect(asked()).toBeGreaterThan(0)
  })

  // A launch that installs what its model needs downloads under the launch's own fiber. When the
  // launch is interrupted, the download stops with it.
  test("a launch's download stops with the launch", async () => {
    let reached = false
    setEnv(
      "HF_ENDPOINT",
      serve(async (req) => {
        reached = true
        // Holds the download open, sending nothing, until the client goes away. Bounded.
        await new Promise<void>((r) => {
          req.signal.addEventListener("abort", () => r())
          setTimeout(r, 30_000)
        })
        return new Response("")
      })
    )
    const l = await newTestLibrary()
    l.installMissing = true
    await run(l.setBackend(OTHER_MODEL, OTHER_BACKEND, OTHER_VARIANT))
    const outcome = await run(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(l.gateFor("speech")(OTHER_MODEL, true))
        const deadline = Date.now() + 10_000
        while (!reached && Date.now() < deadline) yield* Effect.sleep("10 millis")
        if (!reached) return "never reached"
        const start = Date.now()
        yield* Effect.interruptible(Effect.sync(() => fiber.interruptUnsafe()))
        const exit = yield* Effect.timeoutOption(Fiber.await(fiber), "5 seconds")
        return exit._tag === "None" ? "went on" : Date.now() - start < 5000 ? "stopped" : "slow"
      })
    )
    expect(outcome).toBe("stopped")
  })

  // A launch has no page, so what a download has to tell a person goes in the log, and only that.
  test("launch download notes reach the log", async () => {
    const l = await newTestLibrary()
    logs.length = 0
    await run(
      Effect.gen(function* () {
        const note = l.logNote("the-model")
        yield* note(progress({ phase: "download", file: "m.gguf", done: 5 }))
        yield* note(progress({ phase: "download", file: "m.gguf", note: "It was fetched again." }))
      })
    )
    const notes = logs.filter((x) => x.annotations["event"] === "models.download-note")
    expect(notes.length).toBe(1)
    expect(notes[0]?.message).toEqual(["It was fetched again."])
    expect(notes[0]?.annotations).toMatchObject({ model_id: "the-model", file: "m.gguf" })
    expect(notes[0]?.level).toBe("Warn")
  })

  // A preview of a model whose selected files aren't here sizes them by their pinned sizes, so it gets
  // the same demand as once they're here. It answers "not installed" unless only the memory question is
  // asked, and downloads nothing either way.
  test("a preview sizes missing files as they will be", async () => {
    const { l, asked } = await missingVariant()
    const roomy: HostProvider = {
      topology: () => ({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 48 * GIB }),
      snapshot: Effect.succeed({ available: 50 * GIB, pressure: "normal" }),
      footprint: () => Effect.succeed(undefined)
    }
    const mem = new Controller({
      host: roomy,
      system: { percent: 15, minimumGB: 8 },
      bypass: false,
      sampler: () => Effect.succeed(undefined),
      nvidia: () => false
    })
    const cfg = { ...emptyConfig(), selected: { tts: [OTHER_MODEL] } }
    const svc = await run(
      Service.make(
        serviceDeps({
          modality: "tts",
          kind: "tts",
          catalog: l.catalog,
          memory: mem,
          config: () => cfg,
          gate: l.gateFor("speech"),
          modelsDir: tempDir()
        })
      )
    )
    try {
      const first = await run(Effect.result(svc.previewAdmission(OTHER_MODEL, false)))
      const missing = first._tag === "Failure" ? first.failure : first.success.missing
      expect(missing).toBeInstanceOf(NotInstalledError)
      const absent = await run(svc.previewAdmission(OTHER_MODEL, true))

      // The variant's files, at their pinned sizes. Sparse: nothing is written.
      const e = await run(l.get(OTHER_MODEL))
      fs.mkdirSync(e.dir, { recursive: true, mode: 0o700 })
      for (const a of e.model.variants.find((v) => v.id === OTHER_VARIANT)?.artifacts ?? []) {
        const fd = fs.openSync(join(e.dir, a.filename), "w", 0o600)
        fs.ftruncateSync(fd, a.sizeBytes)
        fs.closeSync(fd)
      }
      const present = await run(svc.previewAdmission(OTHER_MODEL, false))
      expect(present.missing).toBeUndefined()
      expect(absent.demand).toEqual(present.demand)
      expect(absent.preview).toEqual(present.preview)
      expect(asked()).toBe(0)
    } finally {
      await run(svc.close())
    }
  })
})

export { sleep }
