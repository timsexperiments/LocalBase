// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/runtime plan_test.go (TestPlanMatchesTypeScript against testdata/llm-plans.json) and
 * plan_args_test.go, TestGeometryMatchesTypeScript (with LOCALBASE_TEST_MODELS_DIR), plus ports_test.go and the hooks' zero values (test_hooks_test.go).
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { loadWithFormer } from "../../src/catalog/catalog.ts"
import { type Geometry, readGeometrySync } from "../../src/gguf/gguf.ts"
import { primary } from "../../src/catalog/spec.ts"
import { CPU, type Plan as Placement, UNIFIED, AUTO } from "../../src/placement/placement.ts"
import { emptyConfig } from "../../src/store/config.ts"
import { backendHost, type LLMPlan, planArgs, planLLM } from "../../src/runtime/plan.ts"
import { MEDIA_DEFAULT_PORTS, portInBlock } from "../../src/runtime/ports.ts"
import { REPO } from "../fixture.ts"

interface GoldenCase {
  readonly modelId: string
  readonly config: { readonly ctxSize: number; readonly ctxMode: string; readonly parallel: string | number }
  readonly memoryGb: number
  readonly geometry:
    | (Omit<Geometry, "slidingWindow" | "contextLength" | "fullKVHeads" | "swaKVHeads"> & {
        readonly fullKvHeads: number
        readonly swaKvHeads: number
        readonly slidingWindow: number | null
        readonly contextLength: number | null
      })
    | null
  readonly error?: string
  readonly ctxSize: number
  readonly slots: number
  readonly kvType: string
  readonly demand: unknown
  readonly args: ReadonlyArray<string>
  readonly budget: unknown
}

const golden = JSON.parse(readFileSync(join(REPO, "internal/runtime/testdata/llm-plans.json"), "utf8")) as {
  readonly platform: string
  readonly cases: ReadonlyArray<GoldenCase>
}
const catalog = Effect.runSync(loadWithFormer())

/** The golden's TS geometry as a Geometry (tsGeometry.toGo). */
const toGeometry = (g: GoldenCase["geometry"]): Geometry | undefined =>
  g === null
    ? undefined
    : {
        architecture: g.architecture,
        blockCount: g.blockCount,
        fullKVHeads: g.fullKvHeads,
        swaKVHeads: g.swaKvHeads,
        slidingWindow: g.slidingWindow ?? 0,
        keyLength: g.keyLength,
        valueLength: g.valueLength,
        swaKeyLength: g.swaKeyLength,
        swaValueLength: g.swaValueLength,
        q8Compatible: g.q8Compatible,
        recurrentBytesPerSlot: g.recurrentBytesPerSlot,
        contextLength: g.contextLength ?? 0,
        decisionType: g.decisionType
      }

describe("TestPlanMatchesTypeScript", () => {
  for (const c of golden.cases) {
    test(`${c.modelId}/${c.config.ctxSize}-${c.config.ctxMode}-${c.config.parallel}/${c.memoryGb}GB`, () => {
      const cfg = {
        ...emptyConfig(),
        host: "127.0.0.1",
        ctxSize: c.config.ctxSize,
        ctxMode: c.config.ctxMode,
        parallel: String(c.config.parallel)
      }
      const p = planLLM({
        config: cfg,
        spec: catalog.byId(c.modelId),
        modelId: c.modelId,
        modelsDir: "/m",
        memoryGB: c.memoryGb,
        port: 18000,
        geometry: toGeometry(c.geometry)
      })
      if (c.error !== undefined && c.error !== "") {
        expect(p).toBeInstanceOf(Error)
        return
      }
      if (p instanceof Error) throw p
      expect([p.ctxSize, p.parallel.slots, p.kvType]).toEqual([c.ctxSize, c.slots, c.kvType])
      expect<unknown>(p.demand).toEqual(c.demand)
      expect(planArgs(p, golden.platform === "darwin-arm64")).toEqual([...c.args])
      expect<unknown>(p.budget).toEqual(c.budget)
    })
  }
})

// TestGeometryMatchesTypeScript: reads the GGUF headers the golden generator read
// (LOCALBASE_TEST_MODELS_DIR, read only). Skipped without it, as in Go.
const modelsDir = process.env.LOCALBASE_TEST_MODELS_DIR ?? ""
test.skipIf(modelsDir === "")("TestGeometryMatchesTypeScript", () => {
  const seen = new Set<string>()
  for (const c of golden.cases) {
    if (seen.has(c.modelId) || c.geometry === null) continue
    seen.add(c.modelId)
    const file = primary(catalog.byId(c.modelId)!)!.filename
    expect([c.modelId, readGeometrySync(join(modelsDir, file))]).toEqual([c.modelId, toGeometry(c.geometry)])
  }
})

const basePlan = (placement: Placement): LLMPlan => {
  const p = planLLM({
    config: { ...emptyConfig(), ctxSize: 2048, parallel: "1" },
    modelId: "m",
    modelsDir: "",
    memoryGB: 0,
    port: 1
  })
  if (p instanceof Error) throw p
  return { ...p, modelPath: "m", host: "127.0.0.1", kvType: "q8_0", promptCacheMiB: 1, placement }
}

const placement = (p: Partial<Placement>): Placement => ({
  mode: AUTO,
  platform: UNIFIED,
  pool: "",
  gpuLayers: 0,
  totalLayers: 0,
  cpuMoeLayers: 0,
  hostTensors: 0,
  hostLayers: [],
  gpuBytes: 0,
  hostBytes: 0,
  kvBytes: 0,
  workspaceBytes: 0,
  reserveBytes: 0,
  freeVramBytes: 0,
  args: [],
  note: "",
  hostExperts: [],
  ...p
})

test("TestAutomaticPlacementOnAMacAddsNoLogLevel", () => {
  const a = planArgs(basePlan(placement({ totalLayers: 29, gpuLayers: 29 })), true)
  expect(a).not.toContain("-lv")
  expect(a).toContain("--embeddings")
})

test("TestMacCPUPlacementOmitsEmbeddings", () => {
  const p = basePlan(placement({ mode: CPU, gpuLayers: 0, args: ["-ngl", "0"] }))
  expect(planArgs(p, true)).not.toContain("--embeddings")
  expect(planArgs(p, false)).toContain("--embeddings")
  p.placement!.gpuLayers = 1
  expect(planArgs(p, true)).toContain("--embeddings")
})

test("BackendHost keeps backends on loopback", () => {
  expect(backendHost("0.0.0.0")).toBe("127.0.0.1")
  expect(backendHost("localhost")).toBe("localhost")
  expect(backendHost("[::1]")).toBe("::1")
  expect(backendHost("127.0.0.5")).toBe("127.0.0.5")
  expect(backendHost("127.0.0.256")).toBe("127.0.0.1")
  expect(backendHost("192.168.1.2")).toBe("127.0.0.1")
})

test("TestPortInBlock", () => {
  expect(portInBlock(0, "stt", 8081)).toBe(8081)
  ;["llm", "stt", "tts", "image", "video"].forEach((name, i) => expect(portInBlock(30000, name, 8081)).toBe(30000 + i))
})

test("TestMediaDefaultPorts", () => {
  expect(MEDIA_DEFAULT_PORTS).toEqual({ tts: 8092, image: 8090, video: 8091 })
})
