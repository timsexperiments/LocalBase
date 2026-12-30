// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { catalogGeometry } from "../../src/catalog/geometry.ts"
import { AUTO, CPU, type Plan as Placement, UNIFIED } from "../../src/placement/placement.ts"
import {
  allocateParallel,
  backendHost,
  type LLMPlan,
  MIN_CONTEXT_PER_SLOT,
  planArgs,
  planLLM
} from "../../src/runtime/plan.ts"
import { portInBlock } from "../../src/runtime/ports.ts"
import { emptyConfig } from "../../src/store/config.ts"
import { loadWithFormer } from "../catalog/former.ts"

const catalog = Effect.runSync(loadWithFormer())

/** Plans a downloaded model; launch is `<context> <mode> <parallel> <GB of memory>`. */
const plan = (modelId: string, launch: string) => {
  const [ctxSize, ctxMode, parallel, memoryGB] = launch.split(" ") as [string, string, string, string]
  const spec = catalog.byId(modelId)!
  const p = planLLM({
    config: { ...emptyConfig(), llmHost: "127.0.0.1", ctxSize: Number(ctxSize), ctxMode, parallel },
    ...{ spec, modelId, modelsDir: "/m", memoryGB: Number(memoryGB), port: 18000, geometry: catalogGeometry(spec) }
  })
  if (p instanceof Error) throw p
  return p
}

const QWEN = "qwen3.8-27b-q4_k_m"
const CLEF = "clef-flash-q4_k_m"
const EMBEDDING = "qwen3-embedding-0.6b-q8_0"

/** [model, asked, launched, demand (unified host accelerator source), context (recommended per-request reasons)] */
test.each([
  [QWEN, "8192 auto auto 64", "8192 4 q8_0", "21808113248 21446518368 19583788640 derived", "131072 2048 1"],
  [QWEN, "8192 auto auto 16", "4096 1 q8_0", "21137196640 20775601760 18970502752 derived", "4096 4096 1"],
  [QWEN, "65536 explicit 1 64", "65536 1 q8_0", "23276291680 22914696800 21109597792 derived", "131072 65536 0"],
  [QWEN, "65536 explicit 1 16", "65536 1 q8_0", "23276291680 22914696800 21109597792 derived", "4096 65536 1"],
  [QWEN, "4096 explicit 4 64", "4096 2 q8_0", "21313300064 20951705184 19127395936 derived", "131072 2048 2"],
  [QWEN, "6144 auto 4 64", "6144 3 q8_0", "21560706656 21199111776 19355592288 derived", "131072 2048 2"],
  [CLEF, "65536 auto 1 64", "8192 1 q8_0", "10527703040 8551874560 9256828928 measured", "131072 8192 1"],
  [CLEF, "131072 auto auto 16", "32768 4 q8_0", "10023392768 7724389888 9946551808 derived", "32768 8192 2"],
  [EMBEDDING, "8192 auto auto 64", "8192 4 f16", "2519296512 2192386560 2442455552 derived", "32768 2048 1"],
  [EMBEDDING, "65536 explicit 1 64", "32768 1 f16", "5280238080 4953328128 5261027840 derived", "32768 32768 2"]
])("%s asked for %s", (modelId, asked, launched, demand, context) => {
  const p = plan(modelId, asked)
  expect([p.ctxSize, p.parallel.slots, p.kvType].join(" ")).toBe(launched)
  const { unifiedBytes, hostBytes, acceleratorBytes, confidence } = p.demand
  expect([unifiedBytes, hostBytes, acceleratorBytes, confidence].join(" ")).toBe(demand)
  const { recommended_max, effective_context, reasons } = p.budget
  expect([recommended_max, effective_context, reasons.length].join(" ")).toBe(context)
})

test("a context divides over the requests asked for, or as many as it has room for", () => {
  const shares = (ctx: number, asked: number) => {
    const p = allocateParallel(String(asked), 64, 4, ctx)
    if (p instanceof Error) throw p
    return [p.slots, p.asked, p.contextPerSlot]
  }
  for (const asked of [1, 2, 3, 4]) {
    const enough = asked * MIN_CONTEXT_PER_SLOT
    for (const ctx of [enough, enough + 1, 131072]) {
      expect(shares(ctx, asked)).toEqual([asked, undefined, Math.trunc(ctx / asked)])
    }
    if (asked > 1) expect(shares(enough - 1, asked)).toEqual([asked - 1, asked, Math.trunc((enough - 1) / (asked - 1))])
  }
  expect(shares(512, 1)).toEqual([1, undefined, 512])
  expect(shares(512, 4)).toEqual([1, 4, 512])
  expect(allocateParallel("auto", 64, 4, 512)).toEqual({ slots: 1, isAuto: true, contextPerSlot: 512 })
})

const COMMON = "--host 127.0.0.1 --port 18000 -c 8192 --parallel 4 --no-kv-unified"

test.each([
  [
    QWEN,
    `-m /m/Qwen3.8-27B-Q4_K_M.gguf ${COMMON} --jinja --embeddings --flash-attn on --cache-type-k q8_0 --cache-type-v q8_0 --cache-ram 2048 --cache-reuse 256 --metrics`
  ],
  [
    CLEF,
    `-m /m/Clef-Flash-Q4_K_M.gguf ${COMMON} -b 2048 -ub 2048 --flash-attn on --cache-type-k q8_0 --cache-type-v q8_0 --cache-ram 0`
  ],
  [
    EMBEDDING,
    `-m /m/Qwen3-Embedding-0.6B-Q8_0.gguf ${COMMON} --embedding --pooling last --flash-attn auto --cache-type-k f16 --cache-type-v f16 --cache-ram 0`
  ]
])("%s is launched with its arguments", (modelId, args) => {
  expect(planArgs(plan(modelId, "8192 auto auto 64"), true).join(" ")).toBe(args)
})

const llms = builtInCatalog().models.filter((m) => m.kind === "llm")

test.each(llms.map((m) => [m.modelId, m] as const))(
  "%s needs the same before and after its download",
  (modelId, spec) => {
    const config = { ...emptyConfig(), ctxSize: 131072, parallel: "auto" }
    const input = { config, spec, modelId, modelsDir: "/absent", memoryGB: 64, port: 1, readHeader: true }
    const before = planLLM(input) as LLMPlan
    const after = planLLM({ ...input, geometry: catalogGeometry(spec)! }) as LLMPlan
    expect(before.demand).toEqual(after.demand)
    expect(before.demand.confidence).not.toBe("estimated")
  }
)

const placed = (over: Partial<Placement>): LLMPlan => ({
  ...plan(QWEN, "2048 auto 1 64"),
  placement: {
    ...{ mode: AUTO, platform: UNIFIED, pool: "", gpuLayers: 0, totalLayers: 0, cpuMoeLayers: 0, hostTensors: 0 },
    ...{ hostLayers: [], hostExperts: [], gpuBytes: 0, hostBytes: 0, kvBytes: 0, workspaceBytes: 0, reserveBytes: 0 },
    ...{ freeVramBytes: 0, args: [], note: "" },
    ...over
  }
})

test.each([
  ["automatic placement on a Mac", placed({ gpuLayers: 29, totalLayers: 29 }), true, true],
  ["only the CPU on a Mac", placed({ mode: CPU, args: ["-ngl", "0"] }), true, false],
  ["only the CPU elsewhere", placed({ mode: CPU, args: ["-ngl", "0"] }), false, true],
  ["one GPU layer on a Mac", placed({ mode: CPU, gpuLayers: 1 }), true, true]
])("chat embeddings with %s", (_, placedPlan, onAMac, offered) => {
  const args = planArgs(placedPlan, onAMac)
  expect(args.includes("--embeddings")).toBe(offered)
  expect(args).not.toContain("-lv")
})

test.each([
  ["0.0.0.0", "127.0.0.1"],
  ["localhost", "localhost"],
  ["[::1]", "::1"],
  ["127.0.0.5", "127.0.0.5"],
  ["127.0.0.256", "127.0.0.1"],
  ["192.168.1.2", "127.0.0.1"]
])("a backend configured for %s listens on %s", (host, want) => {
  expect(backendHost(host)).toBe(want)
})

test("a port belongs to its block", () => {
  expect(portInBlock(0, "stt", 8081)).toBe(8081)
  const ports = ["llm", "stt", "tts", "image", "video"].map((name) => portInBlock(30000, name, 8081))
  expect(ports).toEqual([30000, 30001, 30002, 30003, 30004])
})
