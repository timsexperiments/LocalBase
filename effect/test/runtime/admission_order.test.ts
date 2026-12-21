// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/runtime admission_order_test.go (which evidence sizes a model: observed > measured > feed >
// estimate), host_scaled_test.go (CPU-only launches scale with memory) and preview_missing_test.go.
import { BunServices } from "@effect/platform-bun"
import { afterAll, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Annotation, MemoryPeak, Recipe } from "../../src/catalog/annotations.ts"
import { type Catalog, load, loadLayers } from "../../src/catalog/catalog.ts"
import { primary, type Spec, totalArtifactBytes } from "../../src/catalog/spec.ts"
import { load as loadBackends } from "../../src/backends/definition.ts"
import { GIB, launchShape, llmLaunch } from "../../src/memory/estimate.ts"
import { fromSpec } from "../../src/models/legacy.ts"
import { emptyConfig } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import { NotInstalledError } from "../../src/runtime/errors.ts"
import { LLM, llmDeps } from "../../src/runtime/llm.ts"
import { type LLMPlan, planLLM, recommendedContext } from "../../src/runtime/plan.ts"
import type { Target } from "../../src/runtime/target.ts"
import { controller, MODEL_A, MODEL_B, newTestLLM, run, StepHost } from "./llmtest.ts"

const dirs: Array<string> = []
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))
const tempDir = () => {
  const d = fs.mkdtempSync(join(tmpdir(), "lb-order-"))
  dirs.push(d)
  return d
}

const MEASURED = 2 * GIB
const ESTIMATED = 3 * GIB
const FEED = 5 * GIB
const OBSERVED = 7 * GIB
const launch = llmLaunch({ ctxTokens: 8192, slots: 1 })
const shape = launchShape(launch)
const otherShape = launchShape(llmLaunch({ ctxTokens: 4096, slots: 1 }))

const base = await Effect.runPromise(load(""))
const spec: Spec = (() => {
  const s = base
    .all()
    .find(
      (s) =>
        s.kind === "llm" &&
        (primary(s)?.sha256 ?? "") !== "" &&
        s.source.startsWith("https://huggingface.co/") &&
        s.repositoryRevision !== ""
    )
  if (s === undefined) throw new Error("no catalog LLM with a repository and a hash")
  return s
})()
const sha = primary(spec)!.sha256
const repo = spec.source.slice("https://huggingface.co/".length)
const peak = (launchShape: string, bytes = FEED): MemoryPeak => ({
  variant: "",
  launchShape,
  peakBytes: bytes,
  backendAcceleratorBytes: bytes,
  hostBufferBytes: 0,
  peakRssBytes: 1,
  measuredAt: "",
  hardware: ""
})
const annotation = (revision: string, recipe: Recipe | undefined, ...peaks: Array<MemoryPeak>): Annotation => ({
  repo,
  revision,
  file: primary(spec)!.filename,
  modelId: spec.modelId,
  kind: "",
  status: "",
  unsupportedCapabilities: [],
  memoryPeaks: peaks,
  ...(recipe === undefined ? {} : { recipe })
})
const exact = annotation(spec.repositoryRevision, undefined, peak(shape))

const managerWith = async (cat: Catalog, observed?: { sha: string; shape: string; method: string }) => {
  const st = await Effect.runPromise(Store.open(join(tempDir(), "local-base.db")))
  if (observed !== undefined) {
    await Effect.runPromise(
      st.recordObservedPeak({
        modelId: spec.modelId,
        artifactSha256: observed.sha,
        launchShape: observed.shape,
        peakBytes: OBSERVED,
        method: observed.method
      })
    )
  }
  const m = await Effect.runPromise(
    LLM.make(llmDeps({ store: st, catalog: cat, memory: controller(new StepHost(50)) }), emptyConfig()).pipe(
      Effect.provide(BunServices.layer)
    )
  )
  return { m, close: () => Effect.runPromise(st.close) }
}

const plan = (file: string, artifactBytes: number, bytes: number, confidence: string): LLMPlan =>
  ({
    modelPath: join("/models", file),
    launch,
    artifactBytes,
    demand: { unifiedBytes: bytes, hostBytes: bytes, acceleratorBytes: bytes, confidence }
  }) as unknown as LLMPlan // the fields admissionDemand reads, as the Go test builds it

const good = { sha, shape, method: "footprint" }
const cases: ReadonlyArray<{
  name: string
  observed?: typeof good
  feed?: Annotation
  planConf: string
  modelFile?: string
  noSpec?: boolean
  want: string
}> = [
  { name: "observed beats measured and feed", observed: good, feed: exact, planConf: "measured", want: "observed" },
  { name: "observed beats feed and estimate", observed: good, feed: exact, planConf: "estimated", want: "observed" },
  { name: "measured beats feed", feed: exact, planConf: "measured", want: "measured" },
  { name: "feed beats estimate", feed: exact, planConf: "estimated", want: "feed" },
  { name: "estimate alone", planConf: "estimated", want: "estimated" },
  { name: "measured alone", planConf: "measured", want: "measured" },
  {
    name: "observed at another shape does not apply",
    observed: { sha, shape: otherShape, method: "footprint" },
    feed: exact,
    planConf: "estimated",
    want: "feed"
  },
  {
    name: "observed for another file does not apply",
    observed: { sha: "0".repeat(64), shape, method: "footprint" },
    planConf: "estimated",
    want: "estimated"
  },
  {
    name: "observed without a footprint does not apply",
    observed: { sha, shape, method: "vmhwm" },
    planConf: "estimated",
    want: "estimated"
  },
  {
    name: "feed at another shape does not apply",
    feed: annotation(spec.repositoryRevision, undefined, peak(otherShape)),
    planConf: "estimated",
    want: "estimated"
  },
  {
    name: "feed at another revision does not apply",
    feed: annotation("f".repeat(40), undefined, peak(shape)),
    planConf: "estimated",
    want: "estimated"
  },
  {
    name: "feed with another file's recipe does not apply",
    feed: annotation(
      spec.repositoryRevision,
      {
        modelId: "",
        totalBytes: 0,
        files: [{ role: "primary", sha256: "0".repeat(64), repositoryUrl: "", revision: "", path: "", sizeBytes: 0 }]
      },
      peak(shape)
    ),
    planConf: "estimated",
    want: "estimated"
  },
  {
    name: "no evidence applies to another file",
    observed: good,
    feed: exact,
    planConf: "estimated",
    modelFile: "override.gguf",
    want: "estimated"
  },
  {
    name: "no evidence applies without a catalog entry",
    observed: good,
    feed: exact,
    planConf: "estimated",
    noSpec: true,
    want: "estimated"
  }
]

for (const c of cases) {
  test(`TestAdmissionDemandOrder/${c.name}`, async () => {
    const cat = await Effect.runPromise(
      loadLayers("", c.feed === undefined ? undefined : { url: "feed", entries: [], annotations: [c.feed] })
    )
    const { m, close } = await managerWith(cat, c.observed)
    try {
      const bytes = c.planConf === "measured" ? MEASURED : ESTIMATED
      const p = plan(c.modelFile ?? primary(spec)!.filename, totalArtifactBytes(spec), bytes, c.planConf)
      const d = await Effect.runPromise(m.admissionDemand(c.noSpec ? undefined : cat.byId(spec.modelId), p))
      expect(d.confidence).toBe(c.want)
      if (c.want === "observed") {
        expect(d.unifiedBytes).toBeGreaterThan(OBSERVED)
        expect(d.unifiedBytes).toBe(d.acceleratorBytes)
      } else if (c.want === "feed") expect(d.acceleratorBytes).toBeGreaterThanOrEqual(FEED)
      else expect(d.unifiedBytes).toBe(bytes)
    } finally {
      await close()
    }
  })
}

test("TestAdmissionDemandFeedAddsLocalExtra", async () => {
  const an = annotation(spec.repositoryRevision, undefined, peak(shape, GIB))
  const cat = await Effect.runPromise(loadLayers("", { url: "feed", entries: [], annotations: [an] }))
  const { m, close } = await managerWith(cat)
  try {
    const s = cat.byId(spec.modelId)
    const demand = (artifact: number) =>
      Effect.runPromise(m.admissionDemand(s, plan(primary(spec)!.filename, artifact, 0, "estimated")))
    const same = await demand(totalArtifactBytes(spec))
    const larger = await demand(totalArtifactBytes(spec) + GIB)
    expect(same.confidence).toBe("feed")
    expect(larger.unifiedBytes - same.unifiedBytes).toBe(GIB)
    expect(larger.acceleratorBytes - same.acceleratorBytes).toBe(GIB)
    expect((await demand(totalArtifactBytes(spec) - GIB)).unifiedBytes).toBe(same.unifiedBytes)
  } finally {
    await close()
  }
})

const cpuPlan = async (memGB: number, cpu: boolean, cfg?: (c: ReturnType<typeof emptyConfig>) => void) => {
  const c = { ...emptyConfig(), host: "127.0.0.1", port: 1, ctxSize: 131072, ctxMode: "auto", parallel: "auto" }
  cfg?.(c)
  const p = planLLM({
    config: c,
    spec: base.byId(MODEL_B),
    modelId: MODEL_B,
    modelsDir: tempDir(),
    memoryGB: memGB,
    port: 1,
    cpuOnly: cpu
  })
  if (p instanceof Error) throw p
  return p
}

test("TestCPUOnlyDefaultsScaleWithMemory", async () => {
  for (const [gb, ctx, slots] of [
    [8, 4096, 1],
    [16, 16384, 1],
    [32, 32768, 2]
  ] as const) {
    const p = await cpuPlan(gb, true)
    expect(p.ctxSize).toBeLessThanOrEqual(ctx)
    expect(p.parallel.slots).toBeLessThanOrEqual(slots)
  }
  const full = await cpuPlan(16, false)
  const small = await cpuPlan(16, true)
  expect(small.demand.hostBytes).toBeLessThan(full.demand.hostBytes)
})

test("TestGPUHostsKeepTheirDefaults", async () => {
  for (const gb of [16, 64]) {
    const a = await cpuPlan(gb, false)
    expect(a.ctxSize).toBe(Math.min(recommendedContext(base.byId(MODEL_B), gb), 131072))
  }
})

test("TestCPUOnlyDefaultsYieldToExplicitSettings", async () => {
  const p = await cpuPlan(16, true, (c) => {
    c.ctxMode = "explicit"
    c.ctxSize = 65536
    c.parallel = "2"
  })
  expect([p.ctxSize, p.parallel.slots]).toEqual([65536, 2])
})

test("TestAnLLMPreviewOfFilesThatArentHere", async () => {
  const f = await newTestLLM(controller(new StepHost(50)))
  const m = f.m
  const reg = await Effect.runPromise(loadBackends(""))
  const model = fromSpec(m.d.catalog.byId(MODEL_A)!)
  const target: Target = {
    modelId: MODEL_A,
    model,
    variant: model.variants[0],
    backend: reg.get("llama.cpp-cpu")!,
    dir: f.models,
    manual: false,
    imported: false
  }
  let missing: NotInstalledError | undefined
  m.d.gate = () => Effect.sync(() => ({ target, missing }))
  const here = await run(m.previewAdmission(MODEL_A, false))
  missing = new NotInstalledError({ modelId: MODEL_A })
  const r = await run(Effect.result(m.previewAdmission(MODEL_A, false)))
  expect(Result.isFailure(r) && r.failure).toBeInstanceOf(NotInstalledError)
  const assumed = await run(m.previewAdmission(MODEL_A, true))
  expect(assumed.demand).toEqual(here.demand)
}, 30_000)
