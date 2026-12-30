// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import type { Spec } from "../../src/catalog/spec.ts"
import {
  estimateCatalog,
  feedDemand,
  feedPeakMatchesLaunch,
  llmReference,
  measuredCatalog,
  selectFeedPeak
} from "../../src/memory/catalogEstimate.ts"
import {
  contextPerSequence,
  type Demand,
  estimateLLM,
  fallbackShape,
  GIB,
  hostExtraBytes,
  launchShape,
  llmLaunch,
  llmTerms,
  MIB,
  observedMargin,
  resolveShape,
  wholeGb
} from "../../src/memory/estimate.ts"

const catalog = builtInCatalog()
const bytes = (d: Demand) => [d.unifiedBytes, d.hostBytes, d.acceleratorBytes]

/** [model, estimate, measurement], each unified, host and accelerator bytes. */
test.each<[string, Array<number>, Array<number> | null]>([
  ["qwen3.5-4b-q4_k_m", [4407920608, 4068231136, 4388710368], [4664066048, 3320250368, 4124049408]],
  ["qwen3.6-35b-a3b-iq4_nl_xl", [22515676864, 22150198976, 22496466624], null],
  ["qwen3-embedding-0.6b-q8_0", [1991903744, 1664993792, 1972693504], null],
  ["clef-flash-q4_k_m", [9965762048, 7666759168, 9946551808], [10527703040, 8551874560, 9256828928]],
  ["whisper-base-q8_0", [767316617, 618639497, 364663433], null],
  ["whisper-large-v3-turbo", [2494821387, 2161426187, 2092168203], [2076017728, 1900625920, 2076017728]],
  ["dreamshaper-8-lcm", [5287921600, 2670675904, 5287921600], [5219675013, 3007889408, 5219675013]],
  ["kokoro-82m-v1.0-q8", [1237992704, 1237992704, 0], null],
  ["z-image-turbo-q4_0", [14032149220, 7052827364, 14032149220], [13859679109, 7087439872, 13859679109]],
  ["fastwan2.2-ti2v-5b-q6_k", [16947204016, 10813034416, 6979321856], [17156810998, 13746454528, 6979321856]]
])("%s is estimated and measured", (modelId, estimate, measurement) => {
  const spec = catalog.byId(modelId)!
  expect(bytes(estimateCatalog(spec, undefined))).toEqual(estimate)
  const measured = measuredCatalog(spec, undefined)
  expect(measured ? bytes(measured) : null).toEqual(measurement)
})

test("margins and contexts", () => {
  expect([0, 4, 4.01].map((gib) => wholeGb(gib * GIB))).toEqual([1, 4, 5])
  expect([1, 10].map((gib) => observedMargin(gib * GIB))).toEqual([512 * MIB, GIB])
  expect([contextPerSequence(8192, 1), contextPerSequence(8000, 3)]).toEqual([8192, 2816])
})

test("a model whose header is not known gets a shape from its parameters, or from its size", () => {
  const { geometry, fromGGUF } = fallbackShape(32)
  expect([geometry.blockCount, geometry.fullKVHeads, fromGGUF]).toEqual([64, 512, false])
  expect(resolveShape("7B", "Q4_K_M", 0, undefined)).toEqual(fallbackShape(7))
  expect(resolveShape("", "Q8_0", 8.5e9 / 8, undefined).embeddingLen).toBe(fallbackShape(1).embeddingLen)
  const read = { ...geometry, architecture: "qwen3" }
  expect(resolveShape("7B", "", 0, read)).toEqual({ ...fallbackShape(7), geometry: read, fromGGUF: true })
})

test("a chat estimate adds up its weights, cache, compute and slots", () => {
  const shape = fallbackShape(32)
  const launch = llmLaunch({ ctxTokens: 8192, slots: 1, cacheTypeK: "q8_0", cacheTypeV: "q8_0" })
  expect(launchShape(launch)).toBe("ctx=8192;slots=1;kv=q8_0/q8_0")
  const { kv, compute, slotState } = llmTerms(shape, launch)
  const overhead = 512 * MIB
  expect(estimateLLM(GIB, shape, launch)).toEqual({
    acceleratorBytes: GIB + kv + compute + overhead,
    hostBytes: GIB + kv + slotState + overhead,
    unifiedBytes: GIB + kv + compute + slotState + overhead,
    confidence: "estimated"
  })
  expect(hostExtraBytes(shape, launch)).toBe(slotState + overhead)
  const decision = llmTerms(shape, { ...launch, decision: true })
  expect([decision.kv, decision.compute]).toEqual([0, 8192 * 4 * 16 * shape.embeddingLen])
})

const first = (kind: string, has: (s: Spec) => boolean = () => true) =>
  catalog.models.find((s) => s.kind === kind && has(s))!
const chat = first("llm", (s) => s.llmRuntime === undefined)
const planned = launchShape(llmReference(chat, undefined).launch)
const image = first("image")
const video = first("video", (s) => s.videoRuntime !== undefined)
const { qualification } = video.videoRuntime!
const on = (enabled: boolean | undefined) => (enabled === true ? "on" : "off")

test.each<[string, Spec, string, boolean]>([
  ["chat as planned", chat, planned, true],
  ["chat with another context", chat, "ctx=4096;slots=1;kv=q8_0/q8_0", false],
  ["speech to text", first("stt"), "default", true],
  ["speech with a context", first("tts"), "ctx=2048", true],
  ["speech with no number for its context", first("tts"), "ctx=x", false],
  ["an image", image, `1024x1024;diffusion-fa=${on(image.imageLaunchOptions?.diffusionFlashAttention)}`, true],
  ["an image below the largest size", image, "512x512;diffusion-fa=on", false],
  [
    "a video",
    video,
    [
      `${qualification.maxWidth}x${qualification.maxHeight}`,
      `frames=${qualification.maxFrames}`,
      `cpu-offload=${on(qualification.launchOptions.cpuOffload)}`,
      `diffusion-fa=${on(qualification.launchOptions.diffusionFlashAttention)}`
    ].join(";"),
    true
  ]
])("a feed peak counts only as LocalBase launches the model: %s", (_, spec, shape, counts) => {
  expect(feedPeakMatchesLaunch(spec, shape, undefined)).toBe(counts)
})

test("the highest matching feed peak is planned with a margin", () => {
  const peak = (shape: string, peakBytes: number) => ({
    ...{ variant: "", launchShape: shape, peakBytes, measuredAt: "", hardware: "" },
    ...{ backendAcceleratorBytes: 2 * GIB, hostBufferBytes: GIB, peakRssBytes: 3 * GIB }
  })
  const highest = selectFeedPeak(chat, [peak(planned, 1), peak("other", 9), peak(planned, 5)], undefined)!
  expect(highest.peakBytes).toBe(5)
  expect(feedDemand(chat, highest, GIB, 0)).toEqual({
    ...{ acceleratorBytes: 2.5 * GIB, hostBytes: 3 * GIB, unifiedBytes: 3.5 * GIB },
    confidence: "feed"
  })
})
