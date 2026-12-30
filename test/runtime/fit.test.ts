// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// What a model needs to run here, and what it can do: declared, detected in its files, or probed.
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { primary, type Spec } from "../../src/catalog/spec.ts"
import { MAX_CHAT_TEMPLATE_BYTES } from "../../src/gguf/gguf.ts"
import {
  analyzeChatTemplate,
  mismatchJson,
  readsThinkingSwitch,
  resolveCapabilities
} from "../../src/runtime/capabilities.ts"
import { measuredCatalog, estimateCatalog } from "../../src/memory/catalogEstimate.ts"
import { fitFor, modelFit, observedFit } from "../../src/runtime/fit.ts"
import { chatLoads } from "../../src/runtime/llmPlan.ts"
import { ReadError } from "../../src/store/errors.ts"
import { failureOf, openStore, run } from "../effects.ts"
import { controllerOf, mac, pc, unified } from "../memory/memorytest.ts"
import { tempDir } from "../tempDirs.ts"
import { installSparse } from "./llmtest.ts"

const catalog = builtInCatalog()
const UNIFIED = mac(64)
const SEPARATE = pc(64)
const estimateOf = (s: Spec) => measuredCatalog(s, undefined) ?? estimateCatalog(s, undefined)
const hashed = catalog.all().find((s) => s.kind === "llm" && (primary(s)?.sha256 ?? "") !== "")!

test.each([
  ["qwen3.5-4b-q4_k_m", 5, "measured", "ctx=8192;slots=1;kv=q8_0/q8_0"],
  ["qwen3.6-35b-a3b-iq4_nl_xl", 21, "estimate", "ctx=8192;slots=1;kv=q8_0/q8_0"],
  ["qwen3-embedding-0.6b-q8_0", 2, "estimate", "ctx=8192;slots=1;kv=f16/f16"],
  ["clef-q4_k_m", 23, "estimate", "ctx=8192;slots=1;kv=q8_0/q8_0"],
  ["whisper-base-q8_0", 1, "estimate", "default"],
  ["whisper-large-v3-turbo-q5_0", 2, "estimate", "default"],
  ["whisper-large-v3-turbo", 2, "measured", "default"],
  ["z-image-turbo-q4_0", 14, "measured", "default"]
])("%s fits with %d GB from its %s", (modelId, minVramGb, source, launchShape) => {
  const f = fitFor(catalog.byId(modelId)!, UNIFIED, undefined, [], [])
  expect([f.minVramGb, f.source, f.launchShape]).toEqual([minVramGb, source, launchShape])
})

test.each([
  ["unified", UNIFIED, "fastwan2.2-ti2v-5b-q6_k", 16, 0],
  ["separate", SEPARATE, "fastwan2.2-ti2v-5b-q6_k", 13, 7],
  ["unified", UNIFIED, "qwen3.5-4b-q4_k_m", 5, 0],
  ["separate", SEPARATE, "qwen3.5-4b-q4_k_m", 4, 4]
])("with %s GPU memory %s shows each pool it needs", (_, machine, modelId, minVramGb, gpuMemoryGb) => {
  expect(fitFor(catalog.byId(modelId)!, machine, undefined, [], [])).toMatchObject({ minVramGb, gpuMemoryGb })
})

/** The free memory in MiB that a load needs on a Mac of 8, 16, 24, 32 and 64 GiB, or how it is refused for good. */
test.each<[string, ...Array<number | "gpu" | "memory">]>([
  ["qwen3.5-4b-q4_k_m", 6646, 6781, 6781, 6781, 7327],
  ["qwen3.6-35b-a3b-iq4_nl_xl", "gpu", "gpu", "gpu", 23213, 23759],
  ["clef-flash-q4_k_m", "gpu", 12290, 12290, 12290, 12836],
  ["qwen3-embedding-0.6b-q8_0", 7831, 7822, 7822, 7822, 8368],
  ["whisper-base-q8_0", 3463, 3463, 3463, 3463, 4009],
  ["whisper-large-v3-turbo", 4711, 4711, 4711, 4711, 5257],
  ["z-image-turbo-q4_0", "gpu", "gpu", 16092, 16092, 16638],
  ["flux2-klein-4b-q4_0", "gpu", "gpu", 15011, 15011, 15557],
  ["dreamshaper-8-lcm", 8075, 8075, 8075, 8075, 8621],
  ["fastwan2.2-ti2v-5b-q6_k", "gpu", "memory", 19093, 19093, 19639]
])("%s needs this much free, or never loads", (id, ...want) => {
  const got = [8, 16, 24, 32, 64].map((gib) => {
    const f = fitFor(catalog.byId(id)!, mac(gib), undefined, [], [])
    expect(f.fit === "wont-fit").toBe(f.refused !== undefined)
    return f.refused ?? Math.ceil(f.freeNeededBytes / 2 ** 20)
  })
  expect(got).toEqual(want)
})

test.each([
  ["its usual load fits beside the reserve", "qwen3.5-4b-q4_k_m", mac(24), "fits"],
  ["only a smaller load does", "qwen3.5-4b-q4_k_m", mac(16), "tight"],
  ["it takes from the reserve", "z-image-turbo-q4_0", mac(24), "tight"],
  ["nearly all memory must be free", "dreamshaper-8-lcm", mac(8), "unlikely"],
  ["it is past the assumed GPU limit", "flux2-klein-4b-q4_0", mac(16), "wont-fit"],
  ["Metal reports a higher GPU limit", "flux2-klein-4b-q4_0", mac(16, 12124 * 2 ** 20), "unlikely"],
  ["system memory must hold it, whatever a separate GPU holds", "qwen3.8-27b-q4_k_m", pc(16, 24), "wont-fit"],
  ["a separate GPU can't hold it", "juggernaut-xl-v9", pc(64, 8), "unlikely"],
  ["nothing loads below 1.25 reserves without a pressure reading", "whisper-base-q8_0", pc(9), "wont-fit"],
  ["with that much it does", "whisper-base-q8_0", pc(16), "fits"]
])("%s: %s", (_, id, machine, verdict) => {
  expect(fitFor(catalog.byId(id)!, machine, undefined, [], [])).toMatchObject({ fit: verdict })
})

test.each([8, 16, 24, 64])("what a model needs free on a Mac of %d GiB is what admission goes by", async (gib) => {
  const machine = mac(gib)
  for (const s of catalog.all()) {
    const f = fitFor(s, machine, undefined, [], [])
    const loads = s.kind === "llm" ? chatLoads(s, machine, undefined, [], []) : [estimateOf(s)]
    const smallest = { ...loads.reduce((a, b) => (b.unifiedBytes < a.unifiedBytes ? b : a)), tight: true }
    const topology = { systemCapacity: machine.capacityBytes, gpuWorkingSetBytes: machine.gpuLimitBytes }
    const refusedWith = async (free: number) => {
      const { h } = unified(0, topology)
      h.avail = free
      return await failureOf(controllerOf({ ...h, reportsPressure: true }).checkAdmission(smallest))
    }
    expect((await refusedWith(f.freeNeededBytes)) !== undefined, s.modelId).toBe(f.fit === "wont-fit")
    expect(await refusedWith(f.freeNeededBytes - 1), s.modelId).toBeDefined()
  }
})

test("a chat model that no request can load doesn't fit, whatever is free", () => {
  const chat = { ...UNIFIED.chat, parallel: "9" }
  expect(fitFor(hashed, UNIFIED, undefined, [], []).fit).toBe("fits")
  expect(fitFor(hashed, { ...UNIFIED, chat }, undefined, [], []).fit).toBe("wont-fit")
})

test("a model's fit says when the peaks seen for it cannot be read", async () => {
  const dir = tempDir()
  const store = await openStore(dir)
  const models = join(dir, "models")
  mkdirSync(models)
  installSparse(models, hashed)
  const fit = modelFit(store, catalog, hashed, models, UNIFIED)
  expect(await run(fit)).toBeDefined()
  await run(store.sql`DROP TABLE model_observed_memory`)
  const failed = await run(Effect.flip(fit))
  expect(failed).toBeInstanceOf(ReadError)
  expect(failed).toMatchObject({ step: `reading the memory peaks seen for ${hashed.modelId}` })
})

test("an observed peak only raises the figure, until it cannot be read", async () => {
  const store = await openStore()
  const plain = fitFor(hashed, UNIFIED, undefined, [], catalog.plannableFeedPeaks(hashed))
  const observed = () => run(observedFit(store, catalog, hashed, UNIFIED))
  expect(await run(observedFit(undefined, catalog, hashed, UNIFIED))).toEqual({ fit: plain, err: undefined })
  expect(await observed()).toEqual({ fit: plain, err: undefined })
  const { modelId } = hashed
  const { launchShape } = plain
  const artifactSha256 = primary(hashed)!.sha256
  const seen = (peakBytes: number, at = launchShape) =>
    run(store.recordObservedPeak({ modelId, artifactSha256, launchShape: at, peakBytes, method: "footprint" }))
  await seen(plain.demandBytes - 1)
  await seen(plain.demandBytes * 3, "ctx=131072;slots=4;kv=q8_0/q8_0")
  expect((await observed()).fit).toMatchObject({ source: plain.source, demandBytes: plain.demandBytes })
  // A peak includes the 2 GiB prompt cache, which the figure leaves out.
  const demandBytes = plain.demandBytes + 2 ** 30
  const peakBytes = demandBytes + 2 * 2 ** 30
  await seen(peakBytes)
  expect(await observed()).toMatchObject({
    fit: { source: "observed", observedPeakBytes: peakBytes, demandBytes },
    err: undefined
  })
  await run(store.close)
  const unread = await observed()
  expect(unread.err).toBeDefined()
  expect(unread.fit.source).not.toBe("observed")
})

/** `embeddings !decision` → embeddings true, decision false. */
const marks = (text: string): Array<[string, boolean]> =>
  text.split(" ").map((mark) => (mark.startsWith("!") ? [mark.slice(1), false] : [mark, true]))
const words = (text: string) => text.split(" ").filter((word) => word !== "")

type Seen = readonly [capabilities: string, inputs: string]

const EMBEDS: Seen = ["embeddings !long-context !mixture-of-experts", "text"]
const DECIDES: Seen = ["decision long-context !mixture-of-experts", "text image"]

test.each<{ model: string; detected?: Seen; probed?: Seen; capabilities: string; inputs: string; mismatches?: string }>(
  [
    {
      model: "qwen3.5-4b-q4_k_m",
      probed: ["!tool-calling reasoning", "text image"],
      capabilities: "text-generation:declared reasoning:runtime",
      inputs: "runtime text image",
      mismatches: "tool-calling reasoning"
    },
    {
      model: "qwen3-embedding-0.6b-q8_0",
      detected: EMBEDS,
      capabilities: "embeddings:detected multilingual:declared code-retrieval:declared",
      inputs: "detected text"
    },
    {
      model: "clef-flash-q4_k_m",
      detected: DECIDES,
      capabilities: "decision:detected long-context:detected",
      inputs: "detected text image"
    },
    {
      model: "clef-flash-q4_k_m",
      detected: DECIDES,
      probed: ["tool-calling !decision", "text"],
      capabilities: "long-context:detected tool-calling:runtime",
      inputs: "runtime text",
      mismatches: "decision tool-calling"
    },
    {
      model: "clef-q4_k_m",
      capabilities: "decision:declared long-context:declared",
      inputs: "declared text image"
    },
    {
      model: "fastwan2.2-ti2v-5b-q6_k",
      detected: ["speech-to-video !text-to-video !image-to-video", ""],
      capabilities: "speech-to-video:detected",
      inputs: "declared text image",
      mismatches: "text-to-video image-to-video speech-to-video"
    }
  ]
)("$model can do $capabilities", ({ model, detected, probed, capabilities, inputs, mismatches = "" }) => {
  const got = resolveCapabilities(
    catalog.byId(model)!,
    detected && {
      capabilities: new Map(marks(detected[0])),
      inputModalities: detected[1] ? words(detected[1]) : undefined,
      evidence: []
    },
    probed && {
      ...{ modelId: "", artifactSha256: "", buildInfo: "" },
      ...{ capabilities: Object.fromEntries(marks(probed[0])), inputModalities: words(probed[1]) }
    }
  )
  expect(got.capabilities.map((c) => `${c.id}:${c.source}`)).toEqual(words(capabilities))
  expect([got.inputSource, ...got.inputModalities]).toEqual(words(inputs))
  expect(got.mismatches.map((m) => mismatchJson(m)["id"])).toEqual(words(mismatches))
})

test.each([
  ["{% for m in messages %}{{ m.content }}{% endfor %}", false],
  ["{% if tools %}<think>{% endif %}", true]
])("tools and reasoning in the chat template %s: %p", (template, present) => {
  const found = analyzeChatTemplate(template)
  expect([found.get("tool-calling") === true, found.get("reasoning") === true]).toEqual([present, present])
})

test.each([
  ["{% if enable_thinking is defined and not enable_thinking %}<think></think>{% endif %}", true],
  ["<think>{{ message.reasoning_content }}</think>", false],
  ["{# enable_thinking has\nno effect #}<think>", false],
  ["{# a {# b #} enable_thinking", true],
  ["{# a #}{# enable_thinking", true]
])("whether thinking can be switched by %j: %p", (template, switches) => {
  expect(readsThinkingSwitch(template)).toBe(switches)
})

test("a long chat template is read quickly", () => {
  const before = performance.now()
  expect(readsThinkingSwitch("{#".repeat(MAX_CHAT_TEMPLATE_BYTES / 2))).toBe(false)
  expect(performance.now() - before).toBeLessThan(2000)
})
