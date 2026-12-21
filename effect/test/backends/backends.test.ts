// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/backends/backends_test.go. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import * as B from "../../src/backends/backends.ts"
import { REPO } from "../fixture.ts"
import { inspectVariantSync, type Inspection } from "../../src/models/inspect.ts"
import {
  artifact,
  model,
  of,
  ROLE_WEIGHTS,
  SOURCE_DECLARED,
  SOURCE_INSPECT,
  variant,
  type Model,
  type Variant
} from "../../src/models/model.ts"
import { tempDir, writeGGUF } from "../models/helpers.ts"

const run = <A, E>(e: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(e)

const hostOf = (
  os: string,
  arch: string,
  accs: ReadonlyArray<string>,
  reg: B.Registry,
  install: Record<string, string> = {}
): B.Host => {
  const states: Record<string, string> = {}
  for (const d of reg.all()) {
    states[d.id] = B.INSTALLABLE
    if (d.runtime !== undefined && !d.runtime.managed) states[d.id] = B.MISSING
  }
  return B.host({ os, arch, accelerators: accs, install: { ...states, ...install } })
}

const chatModel = (...variants: ReadonlyArray<Variant>): Model =>
  model({ id: "m", name: "M", tasks: ["chat"], capabilities: [], variants })

const gguf = (id: string, arch: string): Variant =>
  variant({
    id,
    format: of("gguf", SOURCE_INSPECT),
    artifacts: [artifact({ filename: id + ".gguf", role: ROLE_WEIGHTS, required: true })],
    ...(arch !== "" ? { architecture: of(arch, SOURCE_INSPECT) } : {})
  })

const mlxVariant = (): Variant =>
  variant({
    id: "mlx-4bit",
    format: of("mlx", SOURCE_DECLARED),
    architecture: of("qwen3", SOURCE_DECLARED),
    artifacts: [artifact({ filename: "model.safetensors", role: ROLE_WEIGHTS, required: true })]
  })

const executable = (): string => {
  const exe = join(tempDir(), "mlx-server")
  fs.writeFileSync(exe, "#!/bin/sh\n", { mode: 0o755 })
  return exe
}

const writeMLX = async (root: string) => {
  const d = B.definition({
    schema: B.SCHEMA,
    id: "mlx-lm",
    name: "MLX LM",
    engine: "mlx",
    adapter: "process-openai/v1",
    tasks: ["chat"],
    formats: ["mlx"],
    architectures: { supported: ["qwen3"], likely: [], unsupported: [] },
    platforms: [{ os: "darwin", arch: "arm64", accelerator: "metal" }],
    launch: B.launch({
      command: executable(),
      args: ["--model", "{model_dir}", "--port", "{port}"],
      memory: {
        weightsFactor: 1.2,
        overheadGb: 1,
        assumption: "weights plus 20% and 1 GB runtime overhead, declared by the person who registered it"
      }
    })
  })
  await run(B.add(root, d))
}

const offered = (rec: B.Recommendation, id: string) => rec.options.some((o) => o.backendId === id)

// Acceptance: the same logical model chooses a Metal/MLX variant on Apple Silicon and a CUDA/Vulkan
// variant on Linux, by explicit rules.
test("platform variants", async () => {
  const root = tempDir()
  await writeMLX(root)
  const reg = B.loadSync(root)
  expect(reg.skipped()).toEqual([])
  const m = chatModel(mlxVariant(), gguf("gguf-q4", "qwen3"))
  const cases: ReadonlyArray<[string, string, string, Array<string>, Record<string, string>, string, string]> = [
    [
      "apple silicon with a custom mlx backend",
      "darwin",
      "arm64",
      ["metal", "cpu"],
      { "mlx-lm": B.INSTALLED },
      "llama.cpp-metal",
      "gguf-q4"
    ],
    [
      "linux cuda",
      "linux",
      "x64",
      ["cuda", "vulkan", "cpu"],
      { "llama.cpp-cuda": B.INSTALLED },
      "llama.cpp-cuda",
      "gguf-q4"
    ],
    ["linux vulkan", "linux", "x64", ["vulkan", "cpu"], {}, "llama.cpp-vulkan", "gguf-q4"],
    ["linux cuda without a cuda build", "linux", "x64", ["cuda", "vulkan", "cpu"], {}, "llama.cpp-vulkan", "gguf-q4"]
  ]
  for (const [name, os, arch, accs, install, backend, v] of cases) {
    const rec = B.recommend(reg, m, hostOf(os, arch, accs, reg, install))
    expect([name, rec.backendId, rec.variantId]).toEqual([name, backend, v])
    expect(rec.options.length).toBe(reg.all().length)
    expect(rec.options[0]?.backendId).toBe(backend)
  }
  // Without an MLX backend, Apple Silicon uses llama.cpp on Metal.
  const reg2 = B.loadSync(tempDir())
  const rec = B.recommend(reg2, m, hostOf("darwin", "arm64", ["metal", "cpu"], reg2))
  expect([rec.backendId, rec.variantId]).toEqual(["llama.cpp-metal", "gguf-q4"])
})

// A custom backend runs a program someone named, so it runs only for a model someone set it on,
// whatever the routing rules prefer and whatever its definition says.
test("a custom backend is never chosen automatically", async () => {
  const root = tempDir()
  await writeMLX(root)
  // As good a match as any for a GGUF, on the engine the rules prefer, and asking for it.
  await run(
    B.add(
      root,
      B.definition({
        schema: B.SCHEMA,
        id: "asks-for-it",
        name: "Asks",
        engine: "mlx",
        adapter: "process-openai/v1",
        automatic: true,
        tasks: ["chat"],
        formats: ["gguf"],
        architectures: { supported: ["qwen3"], likely: [], unsupported: [] },
        platforms: [{ os: "darwin", arch: "arm64", accelerator: "metal" }],
        launch: B.launch({
          command: executable(),
          args: ["--port", "{port}"],
          memory: { weightsFactor: 1.2, overheadGb: 1, assumption: "a test" }
        })
      })
    )
  )
  const reg = B.loadSync(root)
  expect(reg.skipped()).toEqual([])
  for (const id of ["mlx-lm", "asks-for-it"]) expect(reg.get(id)?.builtIn).toBe(false)
  const h = hostOf("darwin", "arm64", ["metal", "cpu"], reg, { "mlx-lm": B.INSTALLED, "asks-for-it": B.INSTALLED })
  // A built-in can run this one, so it gets it.
  let rec = B.recommend(reg, chatModel(mlxVariant(), gguf("gguf-q4", "qwen3")), h)
  expect(rec.backendId).toBe("llama.cpp-metal")
  expect(offered(rec, "mlx-lm") && offered(rec, "asks-for-it")).toBe(true)
  // Nothing else can run this one, and it still takes a person to choose.
  rec = B.recommend(reg, chatModel(mlxVariant()), h)
  expect(rec.backendId).toBe("")
  expect(offered(rec, "mlx-lm")).toBe(true)
})

// Acceptance: a GGUF extension does not establish support; an incomplete multi-file model names its
// missing files.
test("an extension is not evidence", () => {
  const reg = B.loadSync("")
  const h = hostOf("darwin", "arm64", ["metal", "cpu"], reg)
  const dir = tempDir()
  // Not a GGUF at all, despite the name.
  fs.writeFileSync(join(dir, "fake.gguf"), "this is not a model, just text bytes")
  // A real GGUF header for an architecture no backend declares.
  writeGGUF(join(dir, "odd.gguf"), { "general.architecture": "made-up-arch", "general.file_type": 15 }, 4096)
  for (const name of ["fake", "odd"]) {
    const v = variant({
      id: name,
      artifacts: [artifact({ filename: name + ".gguf", role: ROLE_WEIGHTS, required: true })]
    })
    const inspection = inspectVariantSync(v, dir)
    const rec = B.recommend(reg, chatModel(v), h, new Map([[name, inspection]]))
    expect(rec.backendId).toBe("")
    for (const o of rec.options) expect(B.plausible(o.rating)).toBe(false)
    expect(rec.options.length).toBe(reg.all().length)
  }
  // A split GGUF with only its first shard.
  writeGGUF(
    join(dir, "big-00001-of-00003.gguf"),
    { "general.architecture": "qwen3", "split.count": 3, "split.no": 0, "general.file_type": 15 },
    4096
  )
  const v = variant({
    id: "split",
    artifacts: [artifact({ filename: "big-00001-of-00003.gguf", role: ROLE_WEIGHTS, required: true })]
  })
  const inspection: Inspection = inspectVariantSync(v, dir)
  expect(inspection.missing).toEqual(["big-00002-of-00003.gguf", "big-00003-of-00003.gguf"])
  const metal = reg.get("llama.cpp-metal")!
  const f = B.assess(chatModel(v), inspection.variant, metal, h, inspection.missing)
  expect(f.rating).toBe(B.SUPPORTED)
  expect(f.missing.length).toBe(2)
  // A vision model without its projector cannot be served by llama.cpp.
  const vis = { ...chatModel(gguf("v", "qwen3")), capabilities: ["vision"] }
  expect(B.assess(vis, vis.variants[0]!, metal, h).rating).toBe(B.INCOMPATIBLE)
})

// Acceptance: unknown metadata leaves the selection blank while every backend stays manually
// selectable; manual choices survive reinspection; a removed backend is not replaced.
test("selection modes", async () => {
  const root = tempDir()
  await writeMLX(root)
  let reg = B.loadSync(root)
  const h = hostOf("darwin", "arm64", ["metal", "cpu"], reg, { "mlx-lm": B.INSTALLED })
  const unknownVariant = variant({
    id: "x",
    artifacts: [artifact({ filename: "x.bin", role: ROLE_WEIGHTS, required: true })]
  })
  let m = chatModel(unknownVariant)
  let s = B.resolve(reg, m, h, undefined, undefined)
  expect([s.mode, s.backendId, s.finding]).toEqual([B.MODE_AUTO, "", undefined])
  // Any backend can be chosen, including one detection flags.
  const whisper: B.Choice = { mode: B.MODE_MANUAL, backendId: "whisper.cpp-metal", variantId: "" }
  s = B.resolve(reg, m, h, undefined, whisper)
  expect(s.backendId).toBe("whisper.cpp-metal")
  expect(s.finding?.rating).toBe(B.INCOMPATIBLE)
  expect(s.finding?.reasons.length).toBeGreaterThan(0)
  // Reinspection with new facts does not change a manual choice.
  m = chatModel({ ...unknownVariant, format: of("gguf", SOURCE_INSPECT), architecture: of("qwen3", SOURCE_INSPECT) })
  s = B.resolve(reg, m, h, undefined, whisper)
  expect([s.backendId, s.recommendation.backendId]).toEqual(["whisper.cpp-metal", "llama.cpp-metal"])
  // Removing the chosen backend leaves it selected and unavailable.
  const mlx: B.Choice = { mode: B.MODE_MANUAL, backendId: "mlx-lm", variantId: "" }
  s = B.resolve(reg, m, h, undefined, mlx)
  expect([s.backendId, s.unavailable]).toEqual(["mlx-lm", false])
  expect(await run(B.remove(root, "mlx-lm"))).toBe(true)
  expect(await run(B.remove(root, "mlx-lm"))).toBe(false)
  reg = B.loadSync(root)
  s = B.resolve(reg, m, h, undefined, mlx)
  expect([s.backendId, s.unavailable, s.finding]).toEqual(["mlx-lm", true, undefined])
})

describe("custom definition rules", () => {
  const base = () =>
    B.definition({
      schema: B.SCHEMA,
      id: "my-engine",
      name: "Mine",
      engine: "mine",
      adapter: "process-openai/v1",
      tasks: ["chat"],
      formats: ["gguf"],
      platforms: [{ os: "linux", arch: "x64", accelerator: "cpu" }],
      launch: B.launch({
        command: "/bin/sh",
        args: ["--port", "{port}"],
        memory: { weightsFactor: 1, overheadGb: 0, assumption: "weights only" }
      })
    })
  const withLaunch = (d: B.Definition, l: Partial<B.Launch>): B.Definition => ({ ...d, launch: { ...d.launch!, ...l } })
  const bad: Record<string, (d: B.Definition) => B.Definition> = {
    "built-in id": (d) => ({ ...d, id: "llama.cpp-metal" }),
    "unknown adapter": (d) => ({ ...d, adapter: "python-plugin/v1" }),
    "relative command": (d) => withLaunch(d, { command: "bin/server" }),
    "no assumption": (d) => withLaunch(d, { memory: { ...d.launch!.memory!, assumption: "" } }),
    "no port": (d) => withLaunch(d, { args: ["--model", "{model}"] }),
    "wrong schema": (d) => ({ ...d, schema: "localbase.backend/v0" })
  }
  for (const [name, mutate] of Object.entries(bad)) {
    test(name, async () => {
      const r = await run(Effect.result(B.add(tempDir(), mutate(base()))))
      expect(r._tag).toBe("Failure")
    })
  }
  test("load and routing", async () => {
    const root = tempDir()
    await run(B.add(root, base()))
    // A file that does not validate is reported, not loaded.
    fs.writeFileSync(join(B.dir(root), "broken.json"), `{"schema":"localbase.backend/v1","id":"broken"}`, {
      mode: 0o600
    })
    const reg = B.loadSync(root)
    expect(reg.get("my-engine")).toBeDefined()
    expect(reg.get("broken")).toBeUndefined()
    expect(reg.skipped()).toEqual(["broken.json: name is required (at most 80 characters)"])
    // Custom backends are never chosen automatically unless a rule names them.
    const h = hostOf("linux", "x64", ["cpu"], reg, { "my-engine": B.INSTALLED })
    expect(B.recommend(reg, chatModel(gguf("g", "qwen3")), h).backendId).not.toBe("my-engine")
  })
})

test("built-ins load", () => {
  const reg = B.loadSync("")
  for (const d of reg.all()) expect(d.builtIn).toBe(true)
  expect(B.compareVersions("b11671", "b10419")).toBeGreaterThan(0)
  expect(B.compareVersions("v1.2.10", "v1.2.9")).toBeGreaterThan(0)
  // Every file Go embeds is embedded here too.
  const files = fs
    .readdirSync(join(REPO, "internal/backends/builtin"))
    .filter((n) => n.endsWith(".json"))
    .sort()
  expect([...B.BUILTIN_FILE_NAMES]).toEqual(files)
})

// "Likely" or better never comes from a name: only from facts with an evidence source.
test("no rating from names", () => {
  const reg = B.loadSync("")
  const h = hostOf("darwin", "arm64", ["metal", "cpu"], reg)
  const v = variant({
    id: "v",
    format: { value: "gguf", source: "filename", conflict: "" },
    architecture: { value: "llama", source: "filename", conflict: "" },
    artifacts: [artifact({ filename: "llama-3-8b.gguf", role: ROLE_WEIGHTS, required: true })]
  })
  const m = chatModel(v)
  for (const d of reg.all()) {
    const f = B.assess(m, v, d, h)
    expect(B.plausible(f.rating)).toBe(false)
    for (const r of f.reasons) {
      expect(r.code).not.toBe("")
      expect(r.message.endsWith(".")).toBe(true)
    }
  }
  const codes = B.assess(m, v, reg.get("llama.cpp-metal")!, h).reasons.map((r) => r.code)
  expect(codes).toContain(B.CODE_FORMAT_UNKNOWN)
  expect(codes).toContain(B.CODE_ARCH_WEAK_EVIDENCE)
})

const ttsModel = (voice: string): Model =>
  model({
    id: "k",
    tasks: ["speech"],
    capabilities: [],
    variants: [
      variant({
        id: "v",
        format: of("gguf", SOURCE_INSPECT),
        architecture: of("kokoro", SOURCE_INSPECT),
        artifacts: [
          artifact({ filename: "k.gguf", role: ROLE_WEIGHTS, required: true }),
          artifact({ filename: voice, role: "voice", required: true })
        ]
      })
    ]
  })

// CrispASR without a managed package (Linux today) is listed and labelled, never chosen
// automatically; with the pinned macOS package it is chosen for the speech models it is qualified
// on. The Vulkan build stays manual.
test("CrispASR without a pin", () => {
  const reg = B.loadSync("")
  const tts = ttsModel("af.bin")
  // No package for this device.
  let h: B.Host = {
    ...hostOf("darwin", "arm64", ["metal", "cpu"], reg, { "crispasr-metal": B.MISSING, "crispasr-cpu": B.MISSING }),
    unpackaged: { "crispasr-metal": true, "crispasr-cpu": true }
  }
  let rec = B.recommend(reg, tts, h)
  expect(rec.backendId.startsWith("crispasr")).toBe(false)
  for (const o of rec.options) {
    if (o.backendId === "crispasr-metal") expect(o.warnings.map((w) => w.code)).toContain(B.CODE_NO_MANAGED_PACKAGE)
  }
  // The pinned package: installable, chosen.
  h = hostOf("darwin", "arm64", ["metal", "cpu"], reg, {
    "crispasr-metal": B.INSTALLABLE,
    "crispasr-cpu": B.INSTALLABLE
  })
  expect(B.recommend(reg, tts, h).backendId).toBe("crispasr-metal")
  // Recognition is not qualified: a GGUF whisper model goes to whisper.cpp even with CrispASR
  // installed and first in the routing order, and the CrispASR option says why it was passed over.
  const stt = model({
    id: "w",
    tasks: ["transcription"],
    capabilities: [],
    variants: [
      variant({
        id: "v",
        format: of("gguf", SOURCE_INSPECT),
        architecture: of("whisper", SOURCE_INSPECT),
        artifacts: [artifact({ filename: "w.gguf", role: ROLE_WEIGHTS, required: true })]
      })
    ]
  })
  h = hostOf("darwin", "arm64", ["metal", "cpu"], reg, {
    "crispasr-metal": B.INSTALLED,
    "crispasr-cpu": B.INSTALLED,
    "whisper.cpp-metal": B.INSTALLED
  })
  rec = B.recommend(reg, stt, h)
  expect(rec.backendId.startsWith("crispasr")).toBe(false)
  for (const o of rec.options) {
    if (o.backendId === "crispasr-metal") expect(o.warnings.map((w) => w.code)).toContain(B.CODE_MANUAL_ONLY)
  }
  expect(B.recommend(reg, tts, h).backendId).toBe("crispasr-metal")
  const bad = { ...reg.get("crispasr-metal")!, automaticTasks: ["image"] }
  expect(B.validate(bad)).toContain("automaticTasks")
  // The Vulkan build is manual-only, even when installed.
  h = {
    ...hostOf("linux", "x64", ["vulkan", "cpu"], reg, { "crispasr-vulkan": B.INSTALLED, "crispasr-cpu": B.MISSING }),
    unpackaged: { "crispasr-cpu": true }
  }
  expect(B.recommend(reg, tts, h).backendId.startsWith("crispasr")).toBe(false)
})

// CrispASR is automatic only where LocalBase pins a package. On Linux, even an installed copy is
// never picked automatically, and its option says why.
test("an unpinned managed backend is manual only", () => {
  const reg = B.loadSync("")
  const tts = ttsModel("af_heart.bin")
  let h: B.Host = {
    ...hostOf("linux", "x64", ["cpu"], reg, { "crispasr-cpu": B.INSTALLED }),
    unpinned: { "crispasr-cpu": true }
  }
  const rec = B.recommend(reg, tts, h)
  expect(rec.backendId.startsWith("crispasr")).toBe(false)
  const o = rec.options.find((x) => x.backendId === "crispasr-cpu")
  expect(o?.rating).toBe(B.SUPPORTED)
  expect(o?.warnings.map((w) => w.code)).toContain(B.CODE_MANUAL_ONLY)
  // Where it is pinned, the installed copy is chosen.
  h = { ...h, unpinned: {} }
  expect(B.recommend(reg, tts, h).backendId).toBe("crispasr-cpu")
})

// "supported" must mean it will start. This build has no code to start the ONNX adapter, so a model
// with that backend chosen would pass here and fail at the first request.
test("an adapter with no runner is incompatible", () => {
  const reg = B.loadSync("")
  const d = reg.get("onnx-cpu")!
  const v = variant({
    id: "default",
    format: { value: "onnx", source: "catalog", conflict: "" },
    architecture: { value: "kokoro", source: "catalog", conflict: "" }
  })
  const m = model({ id: "kokoro", tasks: ["speech"], variants: [v] })
  const p = d.platforms[0]!
  const f = B.assess(m, v, d, hostOf(p.os, p.arch, ["cpu"], reg))
  expect(f.rating).toBe(B.INCOMPATIBLE)
  expect(f.reasons[0]?.code).toBe(B.CODE_NO_RUNNER)
})

// Go's os.Remove falls back to rmdir: an empty directory in a definition's place goes too.
test("remove takes an empty directory as os.Remove does", async () => {
  const root = tempDir()
  const path = join(root, "backends.d", "stray.json")
  fs.mkdirSync(path, { recursive: true })
  expect(await run(B.remove(root, "stray"))).toBe(true)
  expect(fs.existsSync(path)).toBe(false)
  fs.mkdirSync(path, { recursive: true })
  fs.writeFileSync(join(path, "x"), "")
  const err = await Effect.runPromise(Effect.flip(B.remove(root, "stray")))
  expect(err.message).toBe(`remove ${path}: directory not empty`)
})
