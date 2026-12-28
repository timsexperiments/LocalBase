// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Which backend runs a model on a computer, and the custom definitions someone registers. */
import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import * as B from "../../src/backends/backends.ts"
import { inspectVariantSync } from "../../src/models/inspect.ts"
import {
  artifact,
  decodeModel,
  type Model,
  model,
  of,
  ROLE_WEIGHTS,
  SOURCE_DECLARED,
  SOURCE_INSPECT,
  type Variant,
  variant,
  variantById
} from "../../src/models/model.ts"
import { marshal } from "../../src/shared/json.ts"
import { failureOf, run } from "../effects.ts"
import { REPO } from "../fixture.ts"
import { predates } from "../../src/library/library.ts"
import { BUILD_PINS, EXECUTABLE_FAMILY } from "../../src/runtime/binaries.ts"
import llamaArchitectures from "../../assets/backends/llama.cpp-architectures.json" with { type: "json" }
import { pinnedTag, runnable } from "../../scripts/llama-architectures.ts"
import managedPins from "../../assets/runtime/managed-runtime-manifest.json" with { type: "json" }
import { writeGGUF } from "../gguf/builder.ts"
import { tempDir } from "../tempDirs.ts"
import golden from "./backends.golden.json" with { type: "json" }

const builtIn = B.loadSync("")

type Installs = Readonly<Record<string, string>>

/** A computer whose managed backends can be installed, apart from what `installs` says. */
const computer = (os: string, accelerators: ReadonlyArray<string>, installs: Installs = {}, registry = builtIn) => {
  const states = registry.all().map((d) => [d.id, d.runtime?.managed === false ? B.MISSING : B.INSTALLABLE])
  const arch = os === "darwin" ? "arm64" : "x64"
  return B.host({ os, arch, accelerators, install: { ...Object.fromEntries(states), ...installs } })
}
const mac = (installs: Installs = {}, registry = builtIn) => computer("darwin", ["metal", "cpu"], installs, registry)

const weights = (filename: string) => artifact({ filename, role: ROLE_WEIGHTS, required: true })

const gguf = (architecture: string, id = "gguf-q4"): Variant =>
  variant({
    ...{ id, format: of("gguf", SOURCE_INSPECT), architecture: of(architecture, SOURCE_INSPECT) },
    artifacts: [weights(`${id}.gguf`)]
  })

const mlx = variant({
  ...{ id: "mlx-4bit", format: of("mlx", SOURCE_DECLARED), architecture: of("qwen3", SOURCE_DECLARED) },
  artifacts: [weights("model.safetensors")]
})

const chat = (...variants: ReadonlyArray<Variant>): Model => model({ id: "m", name: "M", tasks: ["chat"], variants })

const speech = (() => {
  const voiced = gguf("kokoro")
  const voice = artifact({ filename: "af.bin", role: "voice", required: true })
  return model({ id: "k", tasks: ["speech"], variants: [{ ...voiced, artifacts: [...voiced.artifacts, voice] }] })
})()

const launch: B.Launch = B.launch({
  ...{ command: "/bin/sh", args: ["--port", "{port}"] },
  memory: { weightsFactor: 1.2, overheadGb: 1, assumption: "weights and a fifth" }
})

/** A valid definition of a backend for qwen3 on this kind of computer. */
const custom = (over: Partial<B.Definition> = {}) =>
  B.definition({
    ...{ schema: B.SCHEMA, id: "my-engine", name: "Mine", engine: "mlx", adapter: "process-openai/v1" },
    ...{ tasks: ["chat"], formats: ["gguf"], launch },
    architectures: { supported: ["qwen3"], likely: [], unsupported: [] },
    platforms: [{ os: "darwin", arch: "arm64", accelerator: "metal" }],
    ...over
  })
const MLX = custom({ id: "mlx-lm", formats: ["mlx"] })

/** A root with these custom backends. */
const registered = async (...definitions: ReadonlyArray<B.Definition>) => {
  const root = tempDir()
  for (const d of definitions) await run(B.add(root, d))
  return root
}

const chosen = (registry: B.Registry, m: Model, host: B.Host) => {
  const { backendId, variantId } = B.recommend(registry, m, host)
  return [backendId, variantId]
}

describe("a recommendation", () => {
  const both = chat(mlx, gguf("qwen3"))

  test.each<[string, B.Host, string]>([
    ["a Mac", mac(), "llama.cpp-metal"],
    [
      "Linux with the CUDA build",
      computer("linux", ["cuda", "vulkan", "cpu"], { "llama.cpp-cuda": B.INSTALLED }),
      "llama.cpp-cuda"
    ],
    ["Linux with an NVIDIA GPU and no CUDA build", computer("linux", ["cuda", "vulkan", "cpu"]), "llama.cpp-vulkan"],
    ["Linux with Vulkan", computer("linux", ["vulkan", "cpu"]), "llama.cpp-vulkan"]
  ])("on %s is its best backend, with every other listed", (_, host, backend) => {
    expect(chosen(builtIn, both, host)).toEqual([backend, "gguf-q4"])
    const { options } = B.recommend(builtIn, both, host)
    expect([options[0]?.backendId, options.length]).toEqual([backend, builtIn.all().length])
  })

  test("never is a custom backend, which runs a program someone named", async () => {
    const eager = custom({ id: "asks-for-it", automatic: true })
    const registry = B.loadSync(await registered(MLX, eager))
    expect([registry.skipped(), registry.get(eager.id)?.builtIn]).toEqual([[], false])
    const host = mac({ [MLX.id]: B.INSTALLED, [eager.id]: B.INSTALLED }, registry)
    expect(chosen(registry, both, host)).toEqual(["llama.cpp-metal", "gguf-q4"])
    expect(chosen(registry, chat(mlx), host)[0]).toBe("")
    const offered = B.recommend(registry, chat(mlx), host).options.map((o) => o.backendId)
    expect(offered).toEqual(expect.arrayContaining([MLX.id, eager.id]))
  })

  test("takes CrispASR only where LocalBase pins its package", () => {
    const linux = computer("linux", ["cpu"], { "crispasr-cpu": B.INSTALLED })
    expect(chosen(builtIn, speech, mac())[0]).toBe("crispasr-metal")
    expect(chosen(builtIn, speech, linux)[0]).toBe("crispasr-cpu")
    const vulkan = { "crispasr-vulkan": B.INSTALLED, "crispasr-cpu": B.MISSING }
    const notPinned: ReadonlyArray<[B.Host, string, string]> = [
      [{ ...linux, unpinned: { "crispasr-cpu": true } }, "crispasr-cpu", B.CODE_MANUAL_ONLY],
      [
        { ...computer("linux", ["vulkan", "cpu"], vulkan), unpackaged: { "crispasr-cpu": true } },
        "crispasr-vulkan",
        B.CODE_MANUAL_ONLY
      ]
    ]
    for (const [host, id, warning] of notPinned) {
      const { backendId, options } = B.recommend(builtIn, speech, host)
      expect(backendId).not.toStartWith("crispasr")
      expect(options.find((o) => o.backendId === id)?.warnings.map((w) => w.code)).toContain(warning)
    }
  })
})

test("every platform a built-in backend names has a package LocalBase pins, apart from these", () => {
  const targets = [...managedPins.targets, ...BUILD_PINS.targets]
  const tag = (os: string, arch: string, executable: string) => {
    const at = targets.filter((t) => t.platform === os && t.architecture === arch)
    const runtimes = at.map((t): Readonly<Record<string, { readonly tag: string } | undefined>> => t.runtimes)
    return runtimes.map((r) => r[EXECUTABLE_FAMILY[executable] ?? ""]?.tag).find((found) => found !== undefined)
  }
  const without = builtIn.all().flatMap((d) =>
    d.platforms
      .filter(({ os, arch, accelerator }) => {
        const pinned = tag(os, arch, d.runtime?.executable ?? "")
        const installs = d.runtime?.managed === true || accelerator === "cpu"
        return pinned === undefined || !installs || predates(d, pinned)
      })
      .map(({ os, arch }) => `${d.id} ${os}/${arch}`)
  )
  expect(without.sort()).toEqual([
    // These run only a program someone has installed.
    "crispasr-cpu linux/x64",
    "crispasr-vulkan linux/x64",
    "llama.cpp-cpu darwin/x64",
    "llama.cpp-cpu linux/arm64",
    "llama.cpp-cuda linux/x64",
    // The pinned Whisper is older than the release these need.
    "whisper.cpp-cpu linux/arm64",
    "whisper.cpp-cpu linux/x64"
  ])
})

describe("a backend's rating", () => {
  const metal = builtIn.get("llama.cpp-metal")!

  test.each<[string, string, string, Model]>([
    ["linux", "arm64", "llama.cpp-cpu", chat(gguf("qwen3"))],
    ["darwin", "x64", "llama.cpp-cpu", chat(gguf("qwen3"))],
    ["linux", "x64", "crispasr-cpu", speech]
  ])("on %s/%s refuses %s, which has no package there, until there is a program for it", (os, arch, id, m) => {
    const on = (install: string) =>
      B.newHost(
        ["cpu"],
        builtIn,
        () => install,
        () => false,
        { os, arch }
      )
    const rate = (host: B.Host) => B.recommend(builtIn, m, host).options.find((o) => o.backendId === id)!
    const { rating, reasons } = rate(on(B.MISSING))
    expect([rating, reasons.map((r) => r.code)]).toEqual([B.INCOMPATIBLE, [B.CODE_NO_MANAGED_PACKAGE]])
    expect(B.plausible(rate(on(B.INSTALLED)).rating)).toBe(true)
  })

  test("is never likely on a file's name alone", () => {
    const named = {
      ...variant({ id: "v", artifacts: [weights("llama-3-8b.gguf")] }),
      ...{ format: { value: "gguf", source: "filename", conflict: "" } },
      ...{ architecture: { value: "llama", source: "filename", conflict: "" } }
    }
    for (const d of builtIn.all()) expect(B.plausible(B.assess(chat(named), named, d, mac()).rating), d.id).toBe(false)
    const codes = B.assess(chat(named), named, metal, mac()).reasons.map((r) => r.code)
    expect(codes).toEqual(expect.arrayContaining([B.CODE_FORMAT_UNKNOWN, B.CODE_ARCH_WEAK_EVIDENCE]))
  })

  test.each<[string, (path: string) => void]>([
    ["text", (path) => fs.writeFileSync(path, "this is not a model, just text bytes")],
    ["a model of an architecture no backend declares", (path) => writeGGUF(path, { "general.architecture": "made-up" })]
  ])("is not raised by a .gguf name on %s", (_, write) => {
    const dir = tempDir()
    write(join(dir, "m.gguf"))
    const v = variant({ id: "v", artifacts: [weights("m.gguf")] })
    const { backendId, options } = B.recommend(builtIn, chat(v), mac(), new Map([["v", inspectVariantSync(v, dir)]]))
    expect(backendId).toBe("")
    expect(options.some((o) => B.plausible(o.rating))).toBe(false)
  })

  test("counts what is missing, and refuses what a model needs and the backend can't do", () => {
    const missing = ["m-00002-of-00002.gguf"]
    expect(B.assess(chat(gguf("qwen3")), gguf("qwen3"), metal, mac(), missing)).toMatchObject({
      ...{ rating: B.SUPPORTED, missing }
    })
    const seesWithoutProjector = { ...chat(gguf("qwen3")), capabilities: ["vision"] }
    expect(B.assess(seesWithoutProjector, gguf("qwen3"), metal, mac()).rating).toBe(B.INCOMPATIBLE)
    const needsConsent = model({ id: "q", tasks: ["speech"], variants: [gguf("qwen3-tts")] })
    for (const id of ["crispasr-metal", "crispasr-cpu"]) {
      expect(B.assess(needsConsent, gguf("qwen3-tts"), builtIn.get(id)!, mac()).rating).toBe(B.INCOMPATIBLE)
    }
  })
})

test("a backend someone chose stays chosen, whatever is learnt or removed", async () => {
  const root = await registered(MLX)
  const registry = B.loadSync(root)
  const host = mac({ [MLX.id]: B.INSTALLED }, registry)
  const unknown = chat(variant({ id: "x", artifacts: [weights("x.bin")] }))
  const choose = (backendId: string): B.Choice => ({ mode: B.MODE_MANUAL, backendId, variantId: "" })
  const resolved = (m: Model, choice?: B.Choice, from = registry) => B.resolve(from, m, host, undefined, choice)
  expect(resolved(unknown)).toMatchObject({ mode: B.MODE_AUTO, backendId: "", finding: undefined })
  const flagged = resolved(unknown, choose("whisper.cpp-metal"))
  expect(flagged).toMatchObject({ backendId: "whisper.cpp-metal", finding: { rating: B.INCOMPATIBLE } })
  expect(flagged.finding?.reasons).not.toEqual([])
  expect(resolved(chat(gguf("qwen3")), choose("whisper.cpp-metal"))).toMatchObject({
    ...{ backendId: "whisper.cpp-metal", recommendation: { backendId: "llama.cpp-metal" } }
  })
  expect(resolved(unknown, choose(MLX.id))).toMatchObject({ backendId: MLX.id, unavailable: false })
  expect([await run(B.remove(root, MLX.id)), await run(B.remove(root, MLX.id))]).toEqual([true, false])
  expect(resolved(unknown, choose(MLX.id), B.loadSync(root))).toMatchObject({
    ...{ backendId: MLX.id, unavailable: true, finding: undefined }
  })
})

describe("a custom definition", () => {
  test.each<[string, Partial<B.Definition>]>([
    ["a built-in's id", { id: "llama.cpp-metal" }],
    ["an unknown adapter", { adapter: "python-plugin/v1" }],
    ["a relative command", { launch: { ...launch, command: "bin/server" } }],
    ["no memory assumption", { launch: { ...launch, memory: { ...launch.memory!, assumption: "" } } }],
    ["no port argument", { launch: { ...launch, args: ["--model", "{model}"] } }],
    ["another schema", { schema: "localbase.backend/v0" }]
  ])("with %s is refused", async (_, over) => {
    const root = tempDir()
    expect(await failureOf(B.add(root, custom(over)))).toBeInstanceOf(B.BackendError)
    expect(B.loadSync(root).all()).toEqual(builtIn.all())
  })

  test("that no longer validates is reported, not loaded", async () => {
    const root = await registered(custom())
    fs.writeFileSync(join(B.dir(root), "broken.json"), `{"schema":"${B.SCHEMA}","id":"broken"}`, { mode: 0o600 })
    const registry = B.loadSync(root)
    expect([registry.get("my-engine")?.name, registry.get("broken")]).toEqual(["Mine", undefined])
    expect(registry.skipped()).toEqual(["broken.json: name is required (at most 80 characters)"])
  })

  test("is removed even when an empty directory has its place", async () => {
    const root = tempDir()
    const path = join(B.dir(root), "stray.json")
    fs.mkdirSync(path, { recursive: true })
    expect(await run(B.remove(root, "stray"))).toBe(true)
    fs.mkdirSync(join(path, "kept"), { recursive: true })
    expect((await failureOf(B.remove(root, "stray")))?.message).toBe(`remove ${path}: directory not empty`)
  })

  test("is read, or refused, as recorded", () => {
    const path = join(tempDir(), "custom.json")
    for (const row of golden.decode as ReadonlyArray<{ input: string; error?: string; marshal?: string }>) {
      fs.writeFileSync(path, row.input)
      const read = B.readCustomSync(path)
      if (read instanceof B.BackendError) expect(read.message, row.input).toBe(row.error ?? "no error")
      else expect([marshal(B.definitionValue(read)), row.error], row.input).toEqual([row.marshal ?? "", undefined])
    }
  })
})

test("selections come out as recorded", () => {
  for (const row of golden.resolve) {
    const { name, model: recorded, host, choice, missing } = JSON.parse(row.input)
    const read = decodeModel(JSON.stringify(recorded))
    if ("error" in read) throw new Error(read.error)
    const inspections = Object.entries<ReadonlyArray<string> | null>(missing ?? {}).map(([id, files]) => {
      return [id, { variant: variantById(read.model, id)!, missing: files ?? [], problems: [] }] as const
    })
    const selection = B.resolve(builtIn, read.model, B.host(host), new Map(inspections), choice ?? undefined)
    expect(marshal(B.selectionValue(selection)), name).toBe(row.selection)
  }
})

test("every definition file is built in, and versions compare by number", () => {
  const files = fs.readdirSync(join(REPO, "assets/backends/builtin")).filter((name) => name.endsWith(".json"))
  expect([...B.BUILTIN_FILE_NAMES]).toEqual(files.sort())
  expect(B.compareVersions("b11671", "b10419")).toBeGreaterThan(0)
  expect(B.compareVersions("v1.2.10", "v1.2.9")).toBeGreaterThan(0)
})

describe("the llama.cpp model types", () => {
  test("come from the one build every platform pins", () => {
    // After moving the pins, run `bun scripts/llama-architectures.ts`.
    expect(llamaArchitectures.tag).toBe(pinnedTag())
  })

  test("leave out projectors, drafts, speech, diffusion, encoder-decoders and what can't load", () => {
    const names = ["clip", "eagle3", "dflash", "gemma4-assistant", "wavtokenizer-dec", "qwen3tts", "pockettts"]
    names.push("moshi", "zonos3", "kokoro", "tiny-voca", "cohere_asr_v2", "t5", "llama", "dream", "gptj", "(unknown)")
    const rows = names.map((n, i) => `    { LLM_ARCH_${n === "(unknown)" ? "UNKNOWN" : i}, "${n}" },`)
    const diffusion = `bool llm_arch_is_diffusion(a) {\n case LLM_ARCH_${names.indexOf("dream")}:\n return true;`
    // The loader has no case for gptj, though it is named.
    const cases = names.flatMap((n, i) => (n === "gptj" || n === "(unknown)" ? [] : `case LLM_ARCH_${i}:`))
    const loader = `llama_model_mapping(arch) {\n${cases.join("\n")}\ndefault:\n}\ncase LLM_ARCH_${names.indexOf("gptj")}:`
    expect(runnable(`LLM_ARCH_NAMES = {\n${rows.join("\n")}\n};\n${diffusion}`, loader)).toEqual(["llama"])
    for (const name of ["gptj", "t5"]) expect(llamaArchitectures.architectures).not.toContain(name)
  })

  test("are picked automatically, as likely", () => {
    for (const [h, id] of [
      [mac(), "llama.cpp-metal"],
      [computer("linux", ["vulkan", "cpu"]), "llama.cpp-vulkan"]
    ] as const) {
      const picked = B.recommend(builtIn, chat(gguf("gemma4")), h)
      expect(picked.backendId).toBe(id)
      expect(picked.options.find((o) => o.backendId === id)?.rating).toBe(B.LIKELY)
      expect(B.recommend(builtIn, chat(gguf("eagle3")), h).backendId).toBe("")
    }
  })
})
