// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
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
  estimateLLM,
  fallbackShape,
  GIB,
  hostExtraBytes,
  launchShape,
  llmLaunch,
  llmTerms,
  MIB,
  minimumMemoryGB,
  observedMargin,
  resolveShape
} from "../../src/memory/estimate.ts"

interface Bytes {
  readonly unifiedBytes: number
  readonly hostBytes: number
  readonly acceleratorBytes: number
}

const bytes = (d: Bytes) => [d.unifiedBytes, d.hostBytes, d.acceleratorBytes]

/** [model, estimate, measurement], each [unified, host, accelerator] bytes. */
type DemandRow = [string, Array<number>, Array<number> | null]

const DEMANDS: ReadonlyArray<DemandRow> = [
  ["qwen3.5-4b-q4_k_m", [4407920608, 4068231136, 4388710368], [4664066048, 3320250368, 4124049408]],
  ["qwen3.6-35b-a3b-iq4_nl_xl", [22515676864, 22150198976, 22496466624], null],
  ["qwen3-embedding-0.6b-q8_0", [1991903744, 1664993792, 1972693504], null],
  ["clef-flash-q4_k_m", [9965762048, 7666759168, 9946551808], [10527703040, 8551874560, 9256828928]],
  ["clef-q4_k_m", [23628287520, 20417547808, 23609077280], null],
  ["whisper-base-q8_0", [767316617, 618639497, 364663433], null],
  ["whisper-large-v3-turbo", [2494821387, 2161426187, 2092168203], [2076017728, 1900625920, 2076017728]],
  ["qwen3-tts-1.7b-base-q4_k_m", [4041382072, 4041382072, 4041382072], [4415553536, 4160536576, 4415553536]],
  ["kokoro-82m-v1.0-q8", [1166106594, 1166106594, 0], [1027719168, 1027719168, 0]],
  ["z-image-turbo-q4_0", [14032149220, 7052827364, 14032149220], [13859679109, 7087439872, 13859679109]],
  ["dreamshaper-8-lcm", [4415506368, 2670675904, 4415506368], [4415616451, 3006021632, 4415616451]],
  ["juggernaut-xl-v9", [15695282780, 7642219100, 15695282780], [15536079503, 7788806144, 15536079503]],
  ["fastwan2.2-ti2v-5b-q6_k", [16947204016, 10813034416, 6979321856], [17156810998, 13746454528, 6979321856]],
  ["wan2.2-s2v-14b-fp8", [34712345882, 23859584282, 19595788288], null]
]

test.each(DEMANDS)("%s is estimated and measured", (modelId, estimate, measurement) => {
  const s = builtInCatalog().byId(modelId)!
  expect(bytes(estimateCatalog(s, undefined))).toEqual(estimate)
  const m = measuredCatalog(s, undefined)
  expect(m === undefined ? null : bytes(m)).toEqual(measurement!)
})

test("margins, contexts and shapes", () => {
  expect(minimumMemoryGB(0)).toBe(1)
  expect(minimumMemoryGB(4 * GIB)).toBe(5) // 4 GiB + 512 MiB
  expect(minimumMemoryGB(20 * GIB)).toBe(22) // 20 GiB + 2 GiB
  expect(observedMargin(GIB)).toBe(512 * MIB)
  expect(observedMargin(10 * GIB)).toBe(GIB)
  expect(contextPerSequence(8192, 1)).toBe(8192)
  expect(contextPerSequence(8000, 3)).toBe(2816)
  const s = fallbackShape(32)
  expect([s.geometry.blockCount, s.geometry.fullKVHeads, s.fromGGUF]).toEqual([64, 512, false])
  expect(resolveShape("7B", "Q4_K_M", 0, undefined).geometry.blockCount).toBe(fallbackShape(7).geometry.blockCount)
  // Without a size, the parameters come from the weights and the quantization's bits.
  expect(resolveShape("", "Q8_0", 8.5e9 / 8, undefined).embeddingLen).toBe(fallbackShape(1).embeddingLen)
  const g = { ...s.geometry, architecture: "qwen3" }
  expect(resolveShape("7B", "", 0, g)).toEqual({ ...fallbackShape(7), geometry: g, fromGGUF: true })
  const l = llmLaunch({ ctxTokens: 8192, slots: 1, cacheTypeK: "q8_0", cacheTypeV: "q8_0" })
  expect(launchShape(l)).toBe("ctx=8192;slots=1;kv=q8_0/q8_0")
  const d = estimateLLM(GIB, s, l)
  expect(d.confidence).toBe("estimated")
  const { kv, compute, slotState } = llmTerms(s, l)
  expect(d).toEqual({
    acceleratorBytes: GIB + kv + compute + 512 * MIB,
    hostBytes: GIB + 512 * MIB + kv + slotState,
    unifiedBytes: GIB + kv + compute + slotState + 512 * MIB,
    confidence: "estimated"
  })
  expect(hostExtraBytes(s, l)).toBe(512 * MIB + slotState)
  // A decision model has no KV cache; its compute grows with the context.
  const dec = llmTerms(s, { ...l, decision: true })
  expect([dec.kv, dec.compute]).toEqual([0, 8192 * 4 * 16 * s.embeddingLen])
})

test("feed peaks are planned only at the launch LocalBase plans", async () => {
  const cat = builtInCatalog()
  const llm = cat.models.find((s) => s.kind === "llm" && s.llmRuntime === undefined)!
  const shape = launchShape(llmReference(llm, undefined).launch)
  expect(feedPeakMatchesLaunch(llm, shape, undefined)).toBe(true)
  expect(feedPeakMatchesLaunch(llm, "ctx=4096;slots=1;kv=q8_0/q8_0", undefined)).toBe(false)
  const peak = (launch: string, peakBytes: number) => ({
    variant: "",
    launchShape: launch,
    peakBytes,
    backendAcceleratorBytes: 2 * GIB,
    hostBufferBytes: GIB,
    peakRssBytes: 3 * GIB,
    measuredAt: "",
    hardware: ""
  })
  const best = selectFeedPeak(llm, [peak(shape, 1), peak("other", 9), peak(shape, 5)], undefined)
  expect(best?.peakBytes).toBe(5)
  expect(feedDemand(llm, best!, GIB, 0)).toEqual({
    acceleratorBytes: 2 * GIB + 512 * MIB,
    hostBytes: 3 * GIB,
    unifiedBytes: 3.5 * GIB,
    confidence: "feed"
  })
  const stt = cat.models.find((s) => s.kind === "stt")!
  expect(feedPeakMatchesLaunch(stt, "default", undefined)).toBe(true)
  const tts = cat.models.find((s) => s.kind === "tts")!
  expect(feedPeakMatchesLaunch(tts, "ctx=2048", undefined)).toBe(true)
  expect(feedPeakMatchesLaunch(tts, "ctx=x", undefined)).toBe(false)
  const image = cat.models.find((s) => s.kind === "image")!
  const fa = image.imageLaunchOptions?.diffusionFlashAttention === true ? "on" : "off"
  expect(feedPeakMatchesLaunch(image, "1024x1024;diffusion-fa=" + fa, undefined)).toBe(true)
  const video = cat.models.find((s) => s.kind === "video" && s.videoRuntime !== undefined)
  if (video?.videoRuntime !== undefined) {
    const q = video.videoRuntime.qualification
    const on = (b: boolean) => (b ? "on" : "off")
    expect(
      feedPeakMatchesLaunch(
        video,
        `${q.maxWidth}x${q.maxHeight};frames=${q.maxFrames};cpu-offload=${on(q.launchOptions.cpuOffload)};diffusion-fa=${on(q.launchOptions.diffusionFlashAttention)}`,
        undefined
      )
    ).toBe(true)
  }
})
