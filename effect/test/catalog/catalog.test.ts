// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The built-in and user catalog layers, decoding, download URLs and video refusals. */
import { describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { BUILT_IN_FILES, builtInEntries } from "../../src/catalog/builtin.ts"
import { load } from "../../src/catalog/catalog.ts"
import { downloadUrl, installation, requiredBytes } from "../../src/catalog/download.ts"
import * as S from "../../src/catalog/spec.ts"
import { REPO } from "../fixture.ts"
import { layers, tempDir } from "./helpers.ts"

const DATA = join(REPO, "effect/assets/catalog")

describe("built-in catalog", () => {
  test("the embedded entries are the data files, in order", () => {
    const files = BUILT_IN_FILES
    const embedded = builtInEntries()
    expect(embedded.length).toBe(files.length)
    files.forEach((rel, i) => {
      expect(JSON.stringify(embedded[i])).toBe(JSON.stringify(JSON.parse(fs.readFileSync(join(DATA, rel), "utf8"))))
    })
  })

  test("every built-in entry decodes", () => {
    const c = layers("")
    expect(c.models.length).toBeGreaterThanOrEqual(10)
    const clef = c.byId("clef-flash-q4_k_m")
    expect(clef).toBeDefined()
    expect(S.isDecision(clef!)).toBe(true)
    expect(S.qualified(clef!)).toBe(true)
    const emb = c.byId("qwen3-embedding-0.6b-q8_0")
    expect(emb !== undefined && S.isEmbedding(emb)).toBe(true)
    expect(c.diagnostics).toEqual([])
  })

  test.each([
    ["the same files", {}, "qualified", "built-in"],
    ["another revision", { repositoryRevision: "0".repeat(40) }, "modified", "user"]
  ])("a complete user entry for a built-in id with %s", (_name, change, trust, tier) => {
    const dir = tempDir()
    const id = "qwen3-embedding-0.6b-q8_0"
    const builtIn = builtInEntries().find((e) => e["modelId"] === id)!
    const added = { ...builtIn, notes: "mine", contextWindowTokens: 4096, ...change }
    fs.writeFileSync(join(dir, "added.json"), JSON.stringify(added), { mode: 0o600 })
    const c = Effect.runSync(load(dir))
    expect(c.diagnostics).toEqual([])
    expect(c.byId(id)).toMatchObject({ trust, tier })
  })

  test("user patches set trust, and bad files are reported", () => {
    const dir = tempDir()
    const write = (name: string, body: string) => fs.writeFileSync(join(dir, name), body, { mode: 0o600 })
    // Non-launch patch keeps qualified trust.
    write("a.json", `{"modelId":"clef-flash-q4_k_m","notes":"mine"}`)
    // Launch-shaped patch makes it modified.
    write("b.json", `{"modelId":"qwen3-embedding-0.6b-q8_0","contextWindowTokens":4096}`)
    // Unknown field is rejected and reported, not fatal.
    write("c.json", `{"modelId":"clef-flash-q4_k_m","bogus":1}`)
    write("d.json", `not json`)
    const c = Effect.runSync(load(dir))
    const clef = c.byId("clef-flash-q4_k_m")!
    expect(clef.notes).toBe("mine")
    expect(clef.trust).toBe("qualified")
    expect(clef.patchedFields).toEqual(["notes"])
    const emb = c.byId("qwen3-embedding-0.6b-q8_0")!
    expect(emb.trust).toBe("modified")
    expect(emb.contextWindowTokens).toBe(4096)
    expect(emb.tier).toBe("user")
    expect(emb.origin).toBe("built-in")
    expect(emb.layerPath).toBe(join(dir, "b.json"))
    expect(c.diagnostics.length).toBe(2)
    expect(c.diagnostics[0]?.message).toStartWith("Skipped: invalid JSON (")
    expect(c.diagnostics[1]).toEqual({
      tier: "user",
      path: join(dir, "c.json"),
      modelId: "clef-flash-q4_k_m",
      message: "Unknown field(s): bogus."
    })
  })

  test("user files: new entries, duplicates, bad patches, unusable files", () => {
    const dir = tempDir()
    const base = builtInEntries()[0]!
    const own = { ...base, modelId: "my-model", notes: "x" }
    fs.writeFileSync(join(dir, "1.json"), JSON.stringify(own))
    fs.writeFileSync(join(dir, "2.json"), JSON.stringify(own))
    fs.writeFileSync(join(dir, "3.json"), `{"modelId":"clef-flash-q4_k_m","storageGb":"big"}`)
    fs.writeFileSync(join(dir, "4.json"), `[1]`)
    fs.writeFileSync(join(dir, "5.json"), `{"modelId":""}`)
    fs.writeFileSync(join(dir, "6.json"), "x".repeat((1 << 20) + 1))
    fs.mkdirSync(join(dir, "7.json"))
    fs.writeFileSync(join(dir, "8.txt"), "ignored")
    const c = layers(dir)
    const mine = c.byId("my-model")!
    expect([mine.trust, mine.origin, mine.tier]).toEqual(["user", "user", "user"])
    expect(c.models.at(-1)?.modelId).toBe("my-model")
    const messages = c.diagnostics.map((d) => `${d.path.slice(dir.length + 1)} ${d.message}`)
    expect(messages).toEqual([
      "6.json Skipped: larger than 1 MiB.",
      "7.json Skipped: not a regular file.",
      `2.json Duplicate entry for "my-model"; ${join(dir, "1.json")} wins.`,
      "3.json The patched entry is invalid: storageGb: Expected number",
      "4.json The file must contain one JSON object (a model spec).",
      '5.json The entry needs a non-empty "modelId".'
    ])
  })

  test("a missing or non-directory user layer is no layer", () => {
    const dir = tempDir()
    expect(layers(join(dir, "missing")).diagnostics).toEqual([])
    fs.writeFileSync(join(dir, "file"), "")
    expect(layers(join(dir, "file")).diagnostics).toEqual([])
  })

  test("replace swaps the contents in place", () => {
    const dir = tempDir()
    const c = layers("")
    fs.writeFileSync(join(dir, "a.json"), JSON.stringify({ ...builtInEntries()[0], modelId: "added" }))
    expect(c.byId("added")).toBeUndefined()
    c.replace(layers(dir))
    expect(c.byId("added")).toBeDefined()
    expect(c.all().length).toBe(c.models.length)
  })
})

describe("decoding", () => {
  test.each([
    [`{"modelId":"x","artifacts":[{"expectedSizeBytes":1.5}]}`, "artifacts.0.expectedSizeBytes:"],
    [`{"modelId":"x","capabilities":[1]}`, "capabilities.0:"],
    [`{"modelId":"x","storageGb":"1"}`, "storageGb:"],
    [`{"modelId":"x","llmRuntime":[]}`, "llmRuntime:"],
    [`{"modelId":"x","imageRuntime":{"artifacts":{},"generation":{"steps":true}}}`, "imageRuntime.generation.steps:"],
    [`{"modelId":"x","artifacts":[{"bogus":1}]}`, "artifacts.0.bogus: unknown field"],
    [`{"modelId":"x","Notes":"a"}`, "Notes: unknown field"]
  ])("%s names the field", (text, field) => {
    const r = S.decodeSpec(text)
    expect(Result.isFailure(r) && r.failure.message).toStartWith(field)
  })

  const minimal = (extra: Record<string, unknown>) =>
    JSON.stringify({
      modelId: "x",
      kind: "llm",
      artifacts: [{ sourcePath: "a", filename: "a", role: "primary" }],
      inputModalities: ["text"],
      outputModalities: ["text"],
      ...extra
    })

  test.each([
    [{ modelId: "" }, "modelId is required"],
    [{ kind: "audio" }, 'kind "audio" is invalid'],
    [{ artifacts: [] }, "artifacts must not be empty"],
    [{ inputModalities: [] }, "modalities must not be empty"],
    [{ artifacts: [{ filename: "../a", role: "primary" }] }, 'artifact filename "../a" is unsafe'],
    [
      {
        artifacts: [
          { filename: "a", role: "primary" },
          { filename: "a", role: "supplementary" }
        ]
      },
      "artifact filenames must be unique"
    ],
    [{ artifacts: [{ filename: "a", role: "supplementary" }] }, "exactly one primary artifact is required"]
  ] as const)("validate %j", (extra, message) => {
    const r = S.decodeSpec(minimal(extra))
    expect(Result.isFailure(r) && r.failure.message).toBe(message)
  })

  test("string capabilities and defaults", () => {
    const r = S.decodeSpec(minimal({ capabilities: ["tool-calling", { id: "reasoning", source: "probe" }] }))
    if (!Result.isSuccess(r)) throw new Error("decode")
    expect(r.success.capabilities).toEqual([
      { id: "tool-calling", source: "declared" },
      { id: "reasoning", source: "probe" }
    ])
    expect(r.success.qualificationState).toBe("qualified")
    expect(S.hasCapability(r.success, "reasoning")).toBe(true)
  })

  test("specJson keeps schema order and leaves empty optional fields out", () => {
    const r = S.decodeSpec(minimal({ notes: "n", contextWindowTokens: 4096 }))
    if (!Result.isSuccess(r)) throw new Error("decode")
    const json = S.specJson(r.success)
    expect(Object.keys(json)).toEqual(S.SPEC_KEY_ORDER.filter((k) => k in json))
    expect(json["artifacts"]).toEqual([{ sourcePath: "a", filename: "a", role: "primary" }])
    expect("displayName" in json).toBe(false)
    expect("llmRuntime" in json).toBe(false)
  })

  test("every shipped data file round-trips through specJson", () => {
    for (const raw of builtInEntries()) {
      const r = S.decodeStrict(raw)
      if (!Result.isSuccess(r)) throw new Error(r.failure.message)
      const again = S.decodeStrict(S.specJson(r.success))
      expect(Result.isSuccess(again) && again.success).toEqual(r.success)
    }
  })
})

describe("spec helpers", () => {
  const spec = layers("").byId("clef-flash-q4_k_m")!
  test("name, primary, projector, sizes", () => {
    expect(S.name(spec)).toBe("Clef Flash")
    expect(S.name({ ...spec, displayName: "" })).toBe("Clef")
    expect(S.primary(spec)?.filename).toBe("Clef-Flash-Q4_K_M.gguf")
    expect(S.projector(spec)?.filename).toBe("mmproj-Clef-Flash-Q8_0.gguf")
    expect(S.projector({ ...spec, kind: "stt" })).toBeUndefined()
    expect(S.totalArtifactBytes(spec)).toBe(6486448288 + 624229728)
    expect(S.artifactSize(spec, "mmproj-Clef-Flash-Q8_0.gguf")).toBe(624229728)
    expect(S.artifactSize(spec, "nope")).toBe(0)
  })

  test("installation and requiredBytes", async () => {
    const small = {
      ...spec,
      artifacts: [
        { ...spec.artifacts[0]!, filename: "a.gguf", expectedSizeBytes: 100 },
        { ...spec.artifacts[1]!, filename: "b.gguf", expectedSizeBytes: 50 }
      ]
    }
    const dir = tempDir()
    expect(await Effect.runPromise(installation(small, dir))).toEqual({ complete: false, bytes: 0 })
    expect(await Effect.runPromise(requiredBytes(small, dir))).toBe(150)
    fs.writeFileSync(join(dir, "a.gguf"), Buffer.alloc(100))
    fs.writeFileSync(join(dir, "b.gguf.partial"), Buffer.alloc(20))
    expect(await Effect.runPromise(installation(small, dir))).toEqual({ complete: false, bytes: 100 })
    expect(await Effect.runPromise(requiredBytes(small, dir))).toBe(30)
    fs.writeFileSync(join(dir, "b.gguf"), Buffer.alloc(50))
    expect(await Effect.runPromise(installation(small, dir))).toEqual({ complete: true, bytes: 150 })
    expect(await Effect.runPromise(requiredBytes(small, dir))).toBe(0)
  })
})

describe("download", () => {
  const a: S.Artifact = {
    sourcePath: "/dir/my file.bin",
    filename: "f",
    expectedSizeBytes: 0,
    sha256: "",
    role: "primary"
  }
  const spec = (source: string): S.SpecFields => ({ ...layers("").models[0]!, source, repositoryRevision: "rev" })

  test("download URLs", () => {
    expect(downloadUrl(spec("https://huggingface.co/org/repo/"), a)).toBe(
      "https://huggingface.co/org/repo/resolve/rev/dir/my file.bin"
    )
    expect(downloadUrl(spec("https://github.com/org/repo"), a)).toBe(
      "https://raw.githubusercontent.com/org/repo/rev/dir/my%20file.bin"
    )
    const own = { ...a, source: { repositoryUrl: "https://huggingface.co/other/repo", revision: "pinned" } }
    expect(downloadUrl(spec("https://huggingface.co/org/repo"), own)).toBe(
      "https://huggingface.co/other/repo/resolve/pinned/dir/my file.bin"
    )
    // An escaped host is not taken for GitHub.
    expect(downloadUrl(spec("https://git%68ub.com/org/repo"), a)).toBe(
      "https://git%68ub.com/org/repo/resolve/rev/dir/my file.bin"
    )
  })
})

describe("video refusals", () => {
  const mac = { platform: "darwin", architecture: "arm64", accelerator: "apple-unified" }
  const nvidia = { platform: "linux", architecture: "x64", accelerator: "nvidia" }
  const withTargets = (...targets: Array<S.VideoTarget>): S.SpecFields => {
    const base = layers("").models[0]!
    const video = layers("").models.find((m) => m.videoRuntime !== undefined)!.videoRuntime!
    return { ...base, videoRuntime: { ...video, supportedTargets: targets } }
  }

  test("video refusals follow the targets", () => {
    expect(S.videoRefusal(withTargets(nvidia))).toBe(S.VIDEO_MODEL_REFUSAL)
    expect(S.videoRefusal(withTargets(nvidia, mac))).toBe(S.VIDEO_HOST_REFUSAL)
    expect(S.videoRefusalOn(withTargets(nvidia), ["linux/x64/nvidia"])).not.toBe(S.VIDEO_MODEL_REFUSAL)
    expect(S.videoRunsAnywhere(withTargets(mac))).toBe(true)
    expect(S.videoRunsAnywhere({ ...layers("").models[0]! })).toBe(false)
  })

  test("the supported video hosts", () => {
    expect(S.supportedVideoTargets()).toEqual(["darwin/arm64/apple-unified"])
  })

  test("every catalog video model gets the right refusal", () => {
    let seen = 0
    for (const s of layers("").all()) {
      if (s.videoRuntime === undefined) continue
      seen++
      const runs = s.videoRuntime.supportedTargets.some(
        (t) => t.platform === "darwin" && t.architecture === "arm64" && t.accelerator === "apple-unified"
      )
      expect(S.videoRefusal(s)).toBe(runs ? S.VIDEO_HOST_REFUSAL : S.VIDEO_MODEL_REFUSAL)
    }
    expect(seen).toBeGreaterThan(0)
  })
})
