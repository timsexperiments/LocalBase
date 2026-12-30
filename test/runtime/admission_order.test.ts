// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// Which evidence sizes a chat model, and the context a computer without a GPU gets.
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { load as loadBackends } from "../../src/backends/definition.ts"
import type { Annotation, MemoryPeak } from "../../src/catalog/annotations.ts"
import { load, loadLayers } from "../../src/catalog/catalog.ts"
import { primary, type Spec, totalArtifactBytes } from "../../src/catalog/spec.ts"
import { GIB, launchShape, llmLaunch } from "../../src/memory/estimate.ts"
import { fromSpec } from "../../src/models/fromSpec.ts"
import { NotInstalledError } from "../../src/runtime/errors.ts"
import { LLM, llmDeps } from "../../src/runtime/llm.ts"
import { type LLMPlan, planLLM } from "../../src/runtime/plan.ts"
import type { Target } from "../../src/runtime/target.ts"
import { type Config, emptyConfig } from "../../src/store/config.ts"
import { openStore } from "../effects.ts"
import { controller, failureOf, MODEL_A, MODEL_B, newTestLLM, run, StepHost } from "./llmtest.ts"

const PLANNED = 2 * GIB
const FEED = 5 * GIB
const OBSERVED = 7 * GIB
const HUB = "https://huggingface.co/"

const launch = llmLaunch({ ctxTokens: 8192, slots: 1 })
const shape = launchShape(launch)
const otherShape = launchShape(llmLaunch({ ctxTokens: 4096, slots: 1 }))
const catalog = await Effect.runPromise(load(""))
const isHashedHubModel = (s: Spec) =>
  s.kind === "llm" && (primary(s)?.sha256 ?? "") !== "" && s.source.startsWith(HUB) && s.repositoryRevision !== ""
const spec = catalog.all().find(isHashedHubModel)!
const { sha256: sha, filename } = primary(spec)!

const peak = (launchShape: string, bytes: number): MemoryPeak => ({
  ...{ variant: "", launchShape, measuredAt: "", hardware: "" },
  ...{ peakBytes: bytes, backendAcceleratorBytes: bytes, hostBufferBytes: 0, peakRssBytes: 1 }
})

const feed = (over: Partial<Annotation> = {}, launchedAs = shape, bytes = FEED): Annotation => ({
  ...{ repo: spec.source.slice(HUB.length), revision: spec.repositoryRevision, file: filename },
  ...{ modelId: spec.modelId, kind: "", status: "", unsupportedCapabilities: [] },
  memoryPeaks: [peak(launchedAs, bytes)],
  ...over
})

const otherFile = { role: "primary", sha256: "0".repeat(64), repositoryUrl: "", revision: "", path: "", sizeBytes: 0 }
const observed = { artifactSha256: sha, launchShape: shape, method: "footprint", peakBytes: OBSERVED }

/** What admission takes for the plan of a model with the given evidence. */
const demandWith = async (evidence: { observed?: typeof observed; feed?: Annotation }) => {
  const layer = evidence.feed && { url: "feed", entries: [], annotations: [evidence.feed] }
  const cat = await Effect.runPromise(loadLayers("", layer))
  const store = await openStore()
  if (evidence.observed !== undefined) {
    const row = { modelId: spec.modelId, ...evidence.observed }
    await Effect.runPromise(store.recordObservedPeak(row))
  }
  const m = await run(LLM.make(llmDeps({ store, catalog: cat, memory: controller(new StepHost(50)) }), emptyConfig()))
  return (confidence: string, { file = filename, inCatalog = true, artifactBytes = totalArtifactBytes(spec) } = {}) => {
    const demand = { unifiedBytes: PLANNED, hostBytes: PLANNED, acceleratorBytes: PLANNED, confidence }
    const plan = { modelPath: join("/models", file), launch, artifactBytes, demand } as LLMPlan
    return Effect.runPromise(m.admissionDemand(inCatalog ? cat.byId(spec.modelId) : undefined, plan))
  }
}

test.each([
  ["a higher peak seen here raises a measured plan", { observed, feed: feed() }, "measured", {}, "observed"],
  ["a higher peak seen here raises a feed's", { observed, feed: feed() }, "estimated", {}, "observed"],
  ["a lower peak leaves a measured plan", { observed: { ...observed, peakBytes: GIB } }, "measured", {}, "measured"],
  [
    "a lower peak leaves a feed's",
    { observed: { ...observed, peakBytes: GIB }, feed: feed() },
    "estimated",
    {},
    "feed"
  ],
  ["a lower peak leaves an estimate", { observed: { ...observed, peakBytes: GIB } }, "estimated", {}, "estimated"],
  ["measured beats feed", { feed: feed() }, "measured", {}, "measured"],
  ["feed beats estimate", { feed: feed() }, "estimated", {}, "feed"],
  ["estimate alone", {}, "estimated", {}, "estimated"],
  [
    "observed as launched differently",
    { observed: { ...observed, launchShape: otherShape } },
    "estimated",
    {},
    "estimated"
  ],
  [
    "observed for another file",
    { observed: { ...observed, artifactSha256: "0".repeat(64) } },
    "estimated",
    {},
    "estimated"
  ],
  ["observed without a footprint", { observed: { ...observed, method: "vmhwm" } }, "estimated", {}, "estimated"],
  ["feed as launched differently", { feed: feed({}, otherShape) }, "estimated", {}, "estimated"],
  ["feed at another revision", { feed: feed({ revision: "f".repeat(40) }) }, "estimated", {}, "estimated"],
  [
    "feed with another file's recipe",
    { feed: feed({ recipe: { modelId: "", totalBytes: 0, files: [otherFile] } }) },
    "estimated",
    {},
    "estimated"
  ],
  ["the plan is for another file", { observed, feed: feed() }, "estimated", { file: "override.gguf" }, "estimated"],
  ["the model is not in the catalog", { observed, feed: feed() }, "estimated", { inCatalog: false }, "estimated"]
])("admission sizes a model from the best evidence: %s", async (_, evidence, planned, plan, want) => {
  const demand = await (await demandWith(evidence))(planned, plan)
  expect(demand.confidence).toBe(want)
  if (want === "observed") expect(demand.unifiedBytes).toBe(OBSERVED)
  else if (want === "feed") expect(demand.acceleratorBytes).toBeGreaterThanOrEqual(FEED)
  else expect(demand.unifiedBytes).toBe(PLANNED)
})

test("a feed figure grows with files larger than the feed's, and does not shrink with smaller ones", async () => {
  const demandOf = await demandWith({ feed: feed({}, shape, GIB) })
  const sized = (extra: number) => demandOf("estimated", { artifactBytes: totalArtifactBytes(spec) + extra })
  const same = await sized(0)
  const larger = await sized(GIB)
  expect([larger.unifiedBytes - same.unifiedBytes, larger.acceleratorBytes - same.acceleratorBytes]).toEqual([GIB, GIB])
  expect((await sized(-GIB)).unifiedBytes).toBe(same.unifiedBytes)
})

test.each([
  ["8 GB without a GPU", 8, true, {}, [4096, 1]],
  ["16 GB without a GPU", 16, true, {}, [16384, 1]],
  ["32 GB without a GPU", 32, true, {}, [32768, 2]],
  ["16 GB with a GPU", 16, false, {}, [131072, 4]],
  ["explicit settings without a GPU", 16, true, { ctxMode: "explicit", ctxSize: 65536, parallel: "2" }, [65536, 2]]
])("the context planned for %s", (_, memoryGB, cpuOnly, settings: Partial<Config>, want) => {
  const config = { ...emptyConfig(), ctxSize: 131072, ctxMode: "auto", parallel: "auto", ...settings }
  const model = { spec: catalog.byId(MODEL_B), modelId: MODEL_B, modelsDir: "/absent", port: 1 }
  const plan = planLLM({ ...model, config, memoryGB, cpuOnly }) as LLMPlan
  expect([plan.ctxSize, plan.parallel.slots]).toEqual(want)
})

test("a preview may assume files that are not here yet", async () => {
  const { m, models } = await newTestLLM(controller(new StepHost(50)))
  const model = fromSpec(m.d.catalog.byId(MODEL_A)!)
  const backend = (await Effect.runPromise(loadBackends(""))).get("llama.cpp-cpu")!
  const target: Target = {
    ...{ modelId: MODEL_A, model, variant: model.variants[0], backend, dir: models },
    ...{ manual: false, imported: false }
  }
  m.d.gate = () => Effect.succeed({ target })
  const here = await run(m.previewAdmission(MODEL_A, false))
  rmSync(models, { recursive: true })
  expect(await failureOf(m.previewAdmission(MODEL_A, false))).toBeInstanceOf(NotInstalledError)
  expect((await run(m.previewAdmission(MODEL_A, true))).demand).toEqual(here.demand)
})
