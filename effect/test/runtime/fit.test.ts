// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** LOCALBASE_TEST_MODELS_ROOT adds capability detection from real model files. */
import { afterAll, expect, test } from "bun:test"
import { Effect } from "effect"
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, ftruncateSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { primary } from "../../src/catalog/spec.ts"
import { ReadError } from "../../src/store/errors.ts"
import * as Store from "../../src/store/store.ts"
import { analyzeChatTemplate, mismatchJson, resolveCapabilities } from "../../src/runtime/capabilities.ts"
import { fitFor, modelFit, observedFit } from "../../src/runtime/fit.ts"
import { run } from "../store/helpers.ts"

const dirs: Array<string> = []
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "lb-runtime-"))
  dirs.push(d)
  return d
}

test.each([
  ["qwen3.5-4b-q4_k_m", 5, "measured", "ctx=8192;slots=1;kv=q8_0/q8_0"],
  ["qwen3.6-35b-a3b-iq4_nl_xl", 24, "estimate", "ctx=8192;slots=1;kv=q8_0/q8_0"],
  ["qwen3-embedding-0.6b-q8_0", 3, "estimate", "ctx=8192;slots=1;kv=f16/f16"],
  ["clef-flash-q4_k_m", 10, "measured", "ctx=8192;slots=1;kv=q8_0/q8_0"],
  ["clef-q4_k_m", 25, "estimate", "ctx=8192;slots=1;kv=q8_0/q8_0"],
  ["whisper-base-q8_0", 1, "estimate", "default"],
  ["whisper-large-v3-turbo", 3, "measured", "default"],
  ["qwen3-tts-1.7b-base-q4_k_m", 5, "measured", "default"],
  ["kokoro-82m-v1.0-q8", 1, "measured", "default"],
  ["z-image-turbo-q4_0", 15, "measured", "default"],
  ["dreamshaper-8-lcm", 5, "measured", "default"],
  ["juggernaut-xl-v9", 16, "measured", "default"],
  ["fastwan2.2-ti2v-5b-q6_k", 8, "measured", "default"],
  ["wan2.2-s2v-14b-fp8", 21, "estimate", "default"]
])("%s fits with %d GB from its %s", (modelId, minVramGb, source, launchShape) => {
  const f = fitFor(builtInCatalog().byId(modelId as string)!, 64, undefined, [], [])
  expect([f.minVramGb, f.source, f.launchShape]).toEqual([minVramGb as number, source as string, launchShape as string])
})

test("model fit reports a failed peak read", async () => {
  const cat = builtInCatalog()
  const spec = cat.all().find((s) => (primary(s)?.sha256 ?? "") !== "")!
  const dir = tempDir()
  const st = await run(Store.open(join(dir, "local-base.db")))
  try {
    const models = join(dir, "models")
    mkdirSync(models, { recursive: true })
    for (const a of spec.artifacts) {
      const fd = openSync(join(models, a.filename), "w")
      ftruncateSync(fd, a.expectedSizeBytes)
      closeSync(fd)
    }
    expect(await run(modelFit(st, cat, spec, models, 64))).toBeDefined()
    await run(st.sql`DROP TABLE model_observed_memory`)
    const r = await run(Effect.flip(modelFit(st, cat, spec, models, 64)))
    expect(r).toBeInstanceOf(ReadError)
    expect((r as ReadError).step).toBe(`reading the memory peaks seen for ${spec.modelId}`)
  } finally {
    await run(st.close)
  }
})

test("observed fit", async () => {
  const cat = builtInCatalog()
  const s = cat.all().find((x) => x.kind === "llm" && (primary(x)?.sha256 ?? "") !== "")!
  const st = await run(Store.open(join(tempDir(), "local-base.db")))
  const plain = fitFor(s, 64, undefined, [], cat.plannableFeedPeaks(s))
  let r = await run(observedFit(undefined, cat, s, 64))
  expect(r.err).toBeUndefined()
  expect(r.fit).toEqual(plain)
  r = await run(observedFit(st, cat, s, 64))
  expect(r.err).toBeUndefined()
  expect(r.fit).toEqual(plain)
  const peak = {
    modelId: s.modelId,
    artifactSha256: primary(s)!.sha256,
    launchShape: plain.launchShape,
    peakBytes: 3 * 2 ** 30,
    method: "footprint",
    observedAt: "2026-01-01T00:00:00.000Z"
  }
  await run(st.recordObservedPeak(peak))
  const seen = fitFor(s, 64, undefined, [peak], cat.plannableFeedPeaks(s))
  r = await run(observedFit(st, cat, s, 64))
  expect(r.err).toBeUndefined()
  expect([r.fit.source, r.fit.observedPeakBytes, r.fit.minVramGb]).toEqual(["observed", 3 * 2 ** 30, seen.minVramGb])
  await run(st.close)
  r = await run(observedFit(st, cat, s, 64))
  expect(r.err).toBeDefined()
  expect(r.fit.source).not.toBe("observed")
})

/** [model, detected [marks, inputs], probed [marks, inputs], resolved, [source, ...inputs], mismatches] */
type CapRow = [
  string,
  [Array<[string, boolean]>, Array<string> | null] | null,
  [Record<string, boolean>, Array<string>] | null,
  Array<string>,
  Array<string>,
  Array<string>
]

const RESOLVED: ReadonlyArray<CapRow> = [
  [
    "qwen3.5-4b-q4_k_m",
    [[], ["text"]],
    [{ "tool-calling": false, reasoning: true }, ["text", "image"]],
    ["text-generation:declared", "reasoning:runtime"],
    ["runtime", "text", "image"],
    ["tool-calling", "reasoning"]
  ],
  [
    "qwen3.5-4b-q4_k_m",
    [[], ["text"]],
    [{ "tool-calling": true, decision: false }, ["text"]],
    ["text-generation:declared", "tool-calling:runtime"],
    ["runtime", "text"],
    []
  ],
  [
    "qwen3.6-35b-a3b-iq4_nl_xl",
    [
      [
        ["long-context", true],
        ["mixture-of-experts", true],
        ["tool-calling", true],
        ["reasoning", true]
      ],
      ["text", "image"]
    ],
    [{ "tool-calling": false, reasoning: true }, ["text", "image"]],
    ["reasoning:runtime", "long-context:detected", "mixture-of-experts:detected"],
    ["runtime", "text", "image"],
    ["tool-calling"]
  ],
  [
    "qwen3-embedding-0.6b-q8_0",
    [
      [
        ["long-context", false],
        ["mixture-of-experts", false],
        ["embeddings", true]
      ],
      ["text"]
    ],
    null,
    ["embeddings:detected", "multilingual:declared", "code-retrieval:declared"],
    ["detected", "text"],
    []
  ],
  [
    "qwen3-embedding-0.6b-q8_0",
    [
      [
        ["long-context", false],
        ["mixture-of-experts", false],
        ["embeddings", true]
      ],
      ["text"]
    ],
    [{ "tool-calling": true, decision: false }, ["text"]],
    ["embeddings:detected", "multilingual:declared", "code-retrieval:declared", "tool-calling:runtime"],
    ["runtime", "text"],
    ["tool-calling"]
  ],
  [
    "clef-flash-q4_k_m",
    [
      [
        ["long-context", true],
        ["mixture-of-experts", false],
        ["decision", true]
      ],
      ["text", "image"]
    ],
    null,
    ["decision:detected", "long-context:detected"],
    ["detected", "text", "image"],
    []
  ],
  [
    "clef-flash-q4_k_m",
    [
      [
        ["long-context", true],
        ["mixture-of-experts", false],
        ["decision", true]
      ],
      ["text", "image"]
    ],
    [{ "tool-calling": true, decision: false }, ["text"]],
    ["long-context:detected", "tool-calling:runtime"],
    ["runtime", "text"],
    ["decision", "tool-calling"]
  ],
  ["clef-q4_k_m", null, null, ["decision:declared", "long-context:declared"], ["declared", "text", "image"], []],
  [
    "clef-q4_k_m",
    null,
    [{ "tool-calling": true, decision: false }, ["text"]],
    ["long-context:declared", "tool-calling:runtime"],
    ["runtime", "text"],
    ["decision", "tool-calling"]
  ],
  [
    "z-image-turbo-q4_0",
    [
      [
        ["text-to-image", true],
        ["image-to-image", false]
      ],
      null
    ],
    null,
    ["text-to-image:detected"],
    ["declared", "text"],
    []
  ],
  [
    "fastwan2.2-ti2v-5b-q6_k",
    [
      [
        ["text-to-video", true],
        ["image-to-video", true],
        ["speech-to-video", false]
      ],
      null
    ],
    null,
    ["text-to-video:detected", "image-to-video:detected"],
    ["declared", "text", "image"],
    []
  ],
  [
    "wan2.2-s2v-14b-fp8",
    [
      [
        ["speech-to-video", true],
        ["text-to-video", false],
        ["image-to-video", false]
      ],
      null
    ],
    null,
    ["speech-to-video:detected"],
    ["declared", "text", "image", "audio"],
    []
  ]
]

test.each(RESOLVED)("%s resolves %j probed as %j", (modelId, detected, probed, capabilities, inputs, mismatched) => {
  const det =
    detected === null
      ? undefined
      : { capabilities: new Map(detected[0]), inputModalities: detected[1] ?? undefined, evidence: [] }
  const rt =
    probed === null
      ? undefined
      : { modelId: "", artifactSha256: "", capabilities: probed[0], inputModalities: probed[1], buildInfo: "" }
  const got = resolveCapabilities(builtInCatalog().byId(modelId)!, det, rt)
  expect(got.capabilities.map((c) => `${c.id}:${c.source}`)).toEqual(capabilities)
  expect([got.inputSource, ...got.inputModalities]).toEqual(inputs)
  expect(got.mismatches.map((m) => mismatchJson(m)["id"])).toEqual(mismatched)
})

test("analyze chat template", () => {
  const plain = analyzeChatTemplate("{% for m in messages %}{{ m.content }}{% endfor %}")
  expect(plain.get("tool-calling") === true || plain.get("reasoning") === true).toBe(false)
  const tools = analyzeChatTemplate("{% if tools %}<think>{% endif %}")
  expect([tools.get("tool-calling"), tools.get("reasoning")]).toEqual([true, true])
})
