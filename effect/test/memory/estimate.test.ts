// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/memory estimates. The catalog half of internal/runtime's TestCatalogMemoryMatchesTypeScript
 * (internal/memory/testdata/catalog-memory.json, from tools/golden/catalog-memory.ts): every
 * built-in model's estimate and measured demand. The fit figure is runtime's.
 */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { loadWithFormer } from "../../src/catalog/catalog.ts"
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
import { MEASUREMENTS, measurementsJson } from "../../src/memory/measurements.ts"
import { REPO } from "../fixture.ts"

interface Bytes {
  readonly unifiedBytes: number
  readonly hostBytes: number
  readonly acceleratorBytes: number
}

const golden = JSON.parse(
  fs.readFileSync(join(REPO, "internal/memory/testdata/catalog-memory.json"), "utf8")
) as ReadonlyArray<{
  readonly modelId: string
  readonly estimate: Bytes
  readonly measured: Bytes | null
}> // the checked-in golden's shape

const bytes = (d: Bytes): Bytes => ({
  unifiedBytes: d.unifiedBytes,
  hostBytes: d.hostBytes,
  acceleratorBytes: d.acceleratorBytes
})

test("every built-in model's estimate and measurement match TypeScript (TestCatalogMemoryMatchesTypeScript)", async () => {
  const cat = await Effect.runPromise(loadWithFormer())
  expect(golden.length).toBeGreaterThan(0)
  for (const c of golden) {
    const s = cat.byId(c.modelId)
    if (s === undefined) throw new Error(`${c.modelId} is not in the catalog`)
    expect([c.modelId, bytes(estimateCatalog(s, undefined))]).toEqual([c.modelId, bytes(c.estimate)])
    const m = measuredCatalog(s, undefined)
    expect([c.modelId, m === undefined ? null : bytes(m)]).toEqual([
      c.modelId,
      c.measured === null ? null : bytes(c.measured)
    ])
  }
})

test("the embedded measurements are measurements.json", () => {
  const text = fs.readFileSync(join(REPO, "internal/memory/measurements.json"), "utf8")
  expect(measurementsJson()).toBe(text)
  expect(MEASUREMENTS.length).toBe((JSON.parse(text) as ReadonlyArray<unknown>).length)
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
  const cat = await Effect.runPromise(loadWithFormer())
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
