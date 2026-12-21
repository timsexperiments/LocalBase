// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/catalog: catalog_test.go, download_test.go, video_refusal_test.go, plus the decoder's
 * Go error texts and json.Marshal output.
 */
import { describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { BUILT_IN_FILES, FORMER_FILES, builtInEntries, formerEntriesRaw } from "../../src/catalog/builtin.ts"
import { load } from "../../src/catalog/catalog.ts"
import { downloadUrl, installation, requiredBytes } from "../../src/catalog/download.ts"
import * as S from "../../src/catalog/spec.ts"
import { REPO } from "../fixture.ts"
import { layers, tempDir } from "./helpers.ts"

const DATA = join(REPO, "internal/catalog/data")

describe("built-in catalog", () => {
  test("the embedded entries are the data files, in order", () => {
    const files = [...BUILT_IN_FILES, ...FORMER_FILES.map((f) => `former/${f}`)]
    const embedded = [...builtInEntries(), ...formerEntriesRaw()]
    expect(embedded.length).toBe(files.length)
    files.forEach((rel, i) => {
      expect(JSON.stringify(embedded[i])).toBe(JSON.stringify(JSON.parse(fs.readFileSync(join(DATA, rel), "utf8"))))
    })
  })

  test("TestBuiltInCatalogDecodesStrictly", () => {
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

  test("TestUserLayer", () => {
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
      "3.json The patched entry is invalid: storageGb: Invalid input: expected number, received string",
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
  // The texts encoding/json gives (checked against Go 1.26).
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    [
      `{"modelId":"x","artifacts":[{"expectedSizeBytes":"a"}]}`,
      "json: cannot unmarshal string into Go struct field Artifact.artifacts.expectedSizeBytes of type int64",
      "artifacts.expectedSizeBytes: Invalid input: expected number, received string"
    ],
    [
      `{"modelId":"x","artifacts":[{"expectedSizeBytes":1.5}]}`,
      "json: cannot unmarshal number 1.5 into Go struct field Artifact.artifacts.expectedSizeBytes of type int64",
      "artifacts.expectedSizeBytes: Invalid input: expected number, received number 1.5"
    ],
    [
      `{"modelId":"x","capabilities":[1]}`,
      "json: cannot unmarshal number into Go struct field Spec.capabilities of type catalog.plain",
      "capabilities: Invalid input: expected object, received number"
    ],
    [
      `{"modelId":"x","capabilities":[{"id":1}]}`,
      "json: cannot unmarshal number into Go struct field Spec.capabilities.id of type string",
      "capabilities.id: Invalid input: expected string, received number"
    ],
    [`{"modelId":"x","capabilities":[{"zz":1}]}`, 'json: unknown field "zz"', 'json: unknown field "zz"'],
    [
      `{"modelId":"x","videoRuntime":{"qualification":{"maxWidth":"a"}}}`,
      "json: cannot unmarshal string into Go struct field .videoRuntime.qualification.maxWidth of type int",
      "videoRuntime.qualification.maxWidth: Invalid input: expected number, received string"
    ],
    [
      `{"modelId":"x","imageRuntime":{"generation":{"steps":true}}}`,
      "json: cannot unmarshal bool into Go struct field Generation.imageRuntime.generation.steps of type int",
      "imageRuntime.generation.steps: Invalid input: expected number, received boolean"
    ],
    [
      `{"modelId":"x","storageGb":"1"}`,
      "json: cannot unmarshal string into Go struct field Spec.storageGb of type float64",
      "storageGb: Invalid input: expected number, received string"
    ],
    [
      `{"modelId":"x","llmRuntime":[]}`,
      "json: cannot unmarshal array into Go struct field Spec.llmRuntime of type catalog.LLMRuntime",
      "llmRuntime: Invalid input: expected object, received array"
    ],
    [
      `{"modelId":"x","artifacts":{}}`,
      "json: cannot unmarshal object into Go struct field Spec.artifacts of type []catalog.Artifact",
      "artifacts: Invalid input: expected array, received object"
    ],
    [`{"modelId":"x","artifacts":[{"bogus":1}]}`, 'json: unknown field "bogus"', 'json: unknown field "bogus"'],
    // Go quotes the key with %q.
    [
      `{"modelId":"x","artifacts":[{"a\\u0001\u007f":1}]}`,
      'json: unknown field "a\\x01\\x7f"',
      'json: unknown field "a\\x01\\x7f"'
    ]
  ]
  test.each(cases)("%s", (text, message, described) => {
    const r = S.decodeSpec(text)
    expect(Result.isFailure(r)).toBe(true)
    if (Result.isFailure(r)) {
      expect(r.failure.message).toBe(message)
      expect(S.describeDecodeError(r.failure)).toBe(described)
    }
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

  test("case-insensitive nested keys, string capabilities and defaults", () => {
    const r = S.decodeSpec(
      minimal({
        artifacts: [{ Filename: "a", role: "primary" }],
        capabilities: ["tool-calling", { id: "reasoning", source: "probe" }, null]
      })
    )
    expect(Result.isSuccess(r)).toBe(true)
    if (Result.isSuccess(r)) {
      expect(r.success.artifacts[0]?.filename).toBe("a")
      expect(r.success.capabilities).toEqual([
        { id: "tool-calling", source: "declared" },
        { id: "reasoning", source: "probe" },
        { id: "", source: "declared" }
      ])
      expect(r.success.qualificationState).toBe("qualified")
      expect(S.hasCapability(r.success, "reasoning")).toBe(true)
    }
  })

  test("marshalSpec writes Go's field order and omitempty", () => {
    const r = S.decodeSpec(minimal({ notes: "<a & b>", contextWindowTokens: 4096 }))
    if (!Result.isSuccess(r)) throw new Error("decode")
    expect(S.marshalSpec(r.success)).toBe(
      '{"modelId":"x","qualificationState":"qualified","kind":"llm","provider":"","family":"","version":"","size":"","quant":"","storageGb":0,"source":"","repositoryRevision":"","artifacts":[{"sourcePath":"a","filename":"a","role":"primary"}],"inputModalities":["text"],"outputModalities":["text"],"contextWindowTokens":4096,"capabilities":[],"commercialStatus":"","catch":"","notes":"\\u003ca \\u0026 b\\u003e"}'
    )
  })

  test("every built-in and former data file round-trips through marshalSpec", () => {
    for (const raw of [...builtInEntries(), ...formerEntriesRaw()]) {
      const r = S.decodeStrict(raw)
      expect(Result.isSuccess(r)).toBe(true)
      if (Result.isSuccess(r)) {
        const again = S.decodeSpec(S.marshalSpec(r.success))
        expect(Result.isSuccess(again) && S.marshalSpec(again.success)).toBe(S.marshalSpec(r.success))
      }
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

  test("TestDownloadURL", () => {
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
    // Go unmarshals the source into struct{ RepositoryURL, Revision string }: keys match in any
    // case, and a field of the wrong type makes the whole source unusable.
    const cased = { ...a, source: { RepositoryURL: "https://huggingface.co/other/repo", REVISION: "pinned" } }
    expect(downloadUrl(spec("https://huggingface.co/org/repo"), cased)).toBe(
      "https://huggingface.co/other/repo/resolve/pinned/dir/my file.bin"
    )
    const badRevision = { ...a, source: { repositoryUrl: "https://huggingface.co/other/repo", revision: 1 } }
    expect(downloadUrl(spec("https://huggingface.co/org/repo"), badRevision)).toBe(
      "https://huggingface.co/org/repo/resolve/rev/dir/my file.bin"
    )
    const nullRevision = { ...a, source: { repositoryUrl: "https://huggingface.co/other/repo", revision: null } }
    expect(downloadUrl(spec("https://huggingface.co/org/repo"), nullRevision)).toBe(
      "https://huggingface.co/other/repo/resolve//dir/my file.bin"
    )
    // Go's url.Parse refuses the escaped ASCII host, so this is not GitHub.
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

  test("TestVideoRefusalsFollowTheTargets", () => {
    expect(S.videoRefusal(withTargets(nvidia))).toBe(S.VIDEO_MODEL_REFUSAL)
    expect(S.videoRefusal(withTargets(nvidia, mac))).toBe(S.VIDEO_HOST_REFUSAL)
    expect(S.videoRefusalOn(withTargets(nvidia), ["linux/x64/nvidia"])).not.toBe(S.VIDEO_MODEL_REFUSAL)
    expect(S.videoRunsAnywhere(withTargets(mac))).toBe(true)
    expect(S.videoRunsAnywhere({ ...layers("").models[0]! })).toBe(false)
  })

  test("TestTheHostRefusalNamesTheSupportedHosts", () => {
    expect(S.supportedVideoTargets()).toEqual(["darwin/arm64/apple-unified"])
  })

  test("TestEveryCatalogVideoModelGetsTheRightRefusal", () => {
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
