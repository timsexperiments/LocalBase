// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { catalogGeometry } from "../../src/catalog/geometry.ts"
import { loadWithFormer } from "../catalog/former.ts"
import type { Geometry } from "../../src/gguf/gguf.ts"
import { CPU, type Plan as Placement, UNIFIED, AUTO } from "../../src/placement/placement.ts"
import { emptyConfig } from "../../src/store/config.ts"
import { backendHost, type LLMPlan, planArgs, planLLM } from "../../src/runtime/plan.ts"
import { MEDIA_DEFAULT_PORTS, portInBlock } from "../../src/runtime/ports.ts"

const catalog = Effect.runSync(loadWithFormer())

const GEOMETRY: Readonly<Record<string, Omit<Geometry, "decisionType"> & { decisionType?: string }>> = {
  "qwen3.8-27b-q4_k_m": {
    architecture: "qwen35",
    blockCount: 65,
    keyLength: 256,
    valueLength: 256,
    swaKeyLength: 256,
    swaValueLength: 256,
    q8Compatible: true,
    recurrentBytesPerSlot: 156893184,
    fullKVHeads: 64,
    swaKVHeads: 0,
    slidingWindow: 0,
    contextLength: 262144
  },
  "clef-flash-q4_k_m": {
    architecture: "clef",
    blockCount: 32,
    keyLength: 256,
    valueLength: 256,
    swaKeyLength: 256,
    swaValueLength: 256,
    q8Compatible: true,
    recurrentBytesPerSlot: 0,
    decisionType: "clef",
    fullKVHeads: 0,
    swaKVHeads: 0,
    slidingWindow: 0,
    contextLength: 262144
  },
  "qwen3-embedding-0.6b-q8_0": {
    architecture: "qwen3",
    blockCount: 28,
    keyLength: 128,
    valueLength: 128,
    swaKeyLength: 128,
    swaValueLength: 128,
    q8Compatible: true,
    recurrentBytesPerSlot: 0,
    fullKVHeads: 224,
    swaKVHeads: 0,
    slidingWindow: 0,
    contextLength: 32768
  }
}

const plan = (modelId: string, ctxSize: number, ctxMode: string, parallel: string, memoryGB: number) => {
  const p = planLLM({
    config: { ...emptyConfig(), llmHost: "127.0.0.1", ctxSize, ctxMode, parallel },
    spec: catalog.byId(modelId),
    modelId,
    modelsDir: "/m",
    memoryGB,
    port: 18000,
    geometry: GEOMETRY[modelId] as Geometry | undefined
  })
  if (p instanceof Error) throw p
  return p
}

/** [model, [ctx, mode, parallel, GB], [launch ctx, slots, KV], demand, [recommended, per request, reasons]] */
type Row = [
  string,
  [number, string, string, number],
  [number, number, string],
  [number, number, number, string],
  [number, number, number]
]

const PLANS: ReadonlyArray<Row> = [
  [
    "qwen3.8-27b-q4_k_m",
    [8192, "auto", "auto", 64],
    [8192, 4, "q8_0"],
    [21808113248, 21446518368, 19583788640, "derived"],
    [131072, 2048, 1]
  ],
  [
    "qwen3.8-27b-q4_k_m",
    [8192, "auto", "auto", 16],
    [4096, 1, "q8_0"],
    [21137196640, 20775601760, 18970502752, "derived"],
    [4096, 4096, 1]
  ],
  [
    "qwen3.8-27b-q4_k_m",
    [65536, "explicit", "1", 64],
    [65536, 1, "q8_0"],
    [23276291680, 22914696800, 21109597792, "derived"],
    [131072, 65536, 0]
  ],
  [
    "qwen3.8-27b-q4_k_m",
    [65536, "explicit", "1", 16],
    [65536, 1, "q8_0"],
    [23276291680, 22914696800, 21109597792, "derived"],
    [4096, 65536, 1]
  ],
  [
    "qwen3.8-27b-q4_k_m",
    [32768, "explicit", "4", 64],
    [32768, 4, "q8_0"],
    [22663751264, 22302156384, 20439426656, "derived"],
    [131072, 8192, 1]
  ],
  [
    "clef-flash-q4_k_m",
    [8192, "auto", "auto", 64],
    [8192, 4, "q8_0"],
    [8299140608, 7724389888, 8222299648, "derived"],
    [131072, 2048, 1]
  ],
  [
    "clef-flash-q4_k_m",
    [65536, "auto", "1", 64],
    [8192, 1, "q8_0"],
    [10527703040, 8551874560, 9256828928, "measured"],
    [131072, 8192, 1]
  ],
  [
    "clef-flash-q4_k_m",
    [131072, "auto", "auto", 16],
    [32768, 4, "q8_0"],
    [10023392768, 7724389888, 9946551808, "derived"],
    [32768, 8192, 2]
  ],
  [
    "qwen3-embedding-0.6b-q8_0",
    [8192, "auto", "auto", 64],
    [8192, 4, "f16"],
    [2519296512, 2192386560, 2442455552, "derived"],
    [32768, 2048, 1]
  ],
  [
    "qwen3-embedding-0.6b-q8_0",
    [65536, "explicit", "1", 64],
    [32768, 1, "f16"],
    [5280238080, 4953328128, 5261027840, "derived"],
    [32768, 32768, 2]
  ]
]

test.each(PLANS)("%s plans %j", (modelId, config, launch, demand, budget) => {
  const p = plan(modelId, ...config)
  expect([p.ctxSize, p.parallel.slots, p.kvType]).toEqual(launch)
  const { unifiedBytes, hostBytes, acceleratorBytes, confidence } = p.demand
  expect([unifiedBytes, hostBytes, acceleratorBytes, confidence]).toEqual(demand)
  expect([p.budget.recommended_max, p.budget.effective_context, p.budget.reasons.length]).toEqual(budget)
})

test.each([
  [
    "qwen3.8-27b-q4_k_m",
    [
      "-m",
      "/m/Qwen3.8-27B-Q4_K_M.gguf",
      "--host",
      "127.0.0.1",
      "--port",
      "18000",
      "-c",
      "8192",
      "--parallel",
      "4",
      "--no-kv-unified",
      "--jinja",
      "--embeddings",
      "--flash-attn",
      "on",
      "--cache-type-k",
      "q8_0",
      "--cache-type-v",
      "q8_0",
      "--cache-ram",
      "2048",
      "--cache-reuse",
      "256"
    ]
  ],
  [
    "clef-flash-q4_k_m",
    [
      "-m",
      "/m/Clef-Flash-Q4_K_M.gguf",
      "--host",
      "127.0.0.1",
      "--port",
      "18000",
      "-c",
      "8192",
      "--parallel",
      "4",
      "--no-kv-unified",
      "-b",
      "2048",
      "-ub",
      "2048",
      "--flash-attn",
      "on",
      "--cache-type-k",
      "q8_0",
      "--cache-type-v",
      "q8_0",
      "--cache-ram",
      "0"
    ]
  ],
  [
    "qwen3-embedding-0.6b-q8_0",
    [
      "-m",
      "/m/Qwen3-Embedding-0.6B-Q8_0.gguf",
      "--host",
      "127.0.0.1",
      "--port",
      "18000",
      "-c",
      "8192",
      "--parallel",
      "4",
      "--no-kv-unified",
      "--embedding",
      "--pooling",
      "last",
      "--flash-attn",
      "auto",
      "--cache-type-k",
      "f16",
      "--cache-type-v",
      "f16",
      "--cache-ram",
      "0"
    ]
  ]
])("%s is launched with its arguments", (modelId, args) => {
  expect(planArgs(plan(modelId as string, 8192, "auto", "auto", 64), true)).toEqual(args as Array<string>)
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

test.each(
  builtInCatalog()
    .models.filter((m) => m.kind === "llm")
    .map((m) => [m.modelId, m] as const)
)("%s needs the same memory before and after it is downloaded", (modelId, spec) => {
  const geometry = catalogGeometry(spec)
  expect(geometry).toBeDefined()
  const config = { ...emptyConfig(), ctxSize: 131072, parallel: "auto" }
  const input = { config, spec, modelId, modelsDir: "/absent", memoryGB: 64, port: 1, readHeader: true }
  const before = planLLM(input)
  const after = planLLM({ ...input, geometry })
  expect(before).not.toBeInstanceOf(Error)
  expect((before as LLMPlan).demand).toEqual((after as LLMPlan).demand)
  expect((before as LLMPlan).demand.confidence).not.toBe("estimated")
})

test("automatic placement on a mac adds no log level", () => {
  const a = planArgs(basePlan(placement({ totalLayers: 29, gpuLayers: 29 })), true)
  expect(a).not.toContain("-lv")
  expect(a).toContain("--embeddings")
})

test("mac CPU placement omits embeddings", () => {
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

test("a port belongs to its block", () => {
  expect(portInBlock(0, "stt", 8081)).toBe(8081)
  ;["llm", "stt", "tts", "image", "video"].forEach((name, i) => expect(portInBlock(30000, name, 8081)).toBe(30000 + i))
})

test("media default ports", () => {
  expect(MEDIA_DEFAULT_PORTS).toEqual({ tts: 8092, image: 8090, video: 8091 })
})
