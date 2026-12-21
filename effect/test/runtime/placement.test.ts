// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/runtime placement_test.go and one_figure_test.go: a load's CPU/GPU placement, its check
// against the backend's startup lines, the gpu:0 pool, and one memory figure for a CPU load.
import { expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { join } from "node:path"
import { primary } from "../../src/catalog/spec.ts"
import { AdmissionError } from "../../src/memory/admission.ts"
import type { Controller } from "../../src/memory/controller.ts"
import { GIB } from "../../src/memory/estimate.ts"
import { GPUPool } from "../../src/memory/gpupool.ts"
import type { HostProvider } from "../../src/memory/host.ts"
import {
  AUTO,
  CPU_ONLY,
  type Device,
  DISCRETE,
  GPU,
  PlacementError,
  type Request,
  RESERVE_BYTES,
  WORKSPACE_BYTES
} from "../../src/placement/placement.ts"
import { emptyConfig } from "../../src/store/config.ts"
import { hostPlacement } from "../../src/runtime/hostPlacement.ts"
import type { LLM, PlacementSource } from "../../src/runtime/llm.ts"
import { planArgs } from "../../src/runtime/plan.ts"
import { writeMoEGGUF } from "../placement/placementtest.ts"
import { controller, MODEL_A, MODEL_B, newTestLLM, run, StepHost, withEnv } from "./llmtest.ts"

/** A discrete GPU with settable free memory. */
const stub = (free: number) => {
  const s = {
    req: { mode: AUTO } as Request,
    free,
    source: undefined as unknown as PlacementSource
  }
  s.source = {
    request: () => Effect.sync(() => s.req),
    device: () =>
      Effect.sync((): Device => ({
        platform: DISCRETE,
        freeVram: s.free,
        hostAvailable: 64 * GIB,
        cpuMoe: true,
        gpuLayers: true
      }))
  }
  return s
}

/** The test LLM with modelA's file replaced by the MoE GGUF, on a discrete GPU too small for all of it. */
const newPlacedLLM = async () => {
  const f = await newTestLLM(controller(new StepHost(50)))
  const p = primary(f.m.d.catalog.byId(MODEL_A)!)!
  writeMoEGGUF(join(f.models, p.filename), p.expectedSizeBytes)
  const s = stub(p.expectedSizeBytes + WORKSPACE_BYTES + RESERVE_BYTES)
  f.m.setPlacementSource(s.source)
  return { m: f.m, stub: s }
}

const failureOf = async (m: LLM, id: string) => {
  const r = await run(Effect.result(m.acquire(id)))
  if (Result.isSuccess(r)) {
    r.success.release()
    return undefined
  }
  return r.failure
}

test("TestPlacementAutoOffloadsExperts", async () => {
  const { m, stub } = await newPlacedLLM()
  ;(await run(m.acquire(MODEL_A))).release()
  const plan = m.running().plan!
  const p = plan.placement
  expect(p?.cpuMoeLayers).toBe(1)
  expect(p?.gpuLayers).toBe(p?.totalLayers)
  expect(p?.args).toEqual(["--n-cpu-moe", "1"])
  expect(plan.placedAt).toBeGreaterThan(0)
  expect(planArgs(plan, false)).toContain("--n-cpu-moe")
  // The plan belongs to the load: more free VRAM does not change it.
  stub.free = 2 ** 40
  ;(await run(m.acquire(MODEL_A))).release()
  expect(m.running().plan!.placement).toBe(p)
}, 30_000)

for (const [env, val] of [
  ["FAKE_PLACEMENT_BUG", "cuda0"],
  ["FAKE_COMPUTE_MIB", "900"]
] as const) {
  test(`TestPlacementMismatchFailsClosed/${env}`, async () => {
    await withEnv({ [env]: val }, async () => {
      const { m } = await newPlacedLLM()
      const err = await failureOf(m, MODEL_A)
      expect(err instanceof PlacementError && err.code).toBe("placement_mismatch")
      expect(m.running().modelId).toBe("")
    })
  }, 30_000)
}

test("TestPlacementGPUOnlyNeverFallsBack", async () => {
  const { m, stub } = await newPlacedLLM()
  stub.req = { mode: GPU }
  const err = await failureOf(m, MODEL_A)
  expect(err instanceof PlacementError && err.code).toBe("placement_does_not_fit")
  expect(m.running().modelId).toBe("")
}, 30_000)

test("TestPlacementGPUPool", async () => {
  {
    const { m, stub } = await newPlacedLLM()
    const free = stub.free
    m.d.gpuPool = new GPUPool({
      reserve: RESERVE_BYTES,
      sample: () => Effect.succeed([{ index: 0, name: "", freeBytes: free, totalBytes: 24 * GIB }]),
      nvidiaPresent: () => true
    })
    expect(await failureOf(m, MODEL_A)).toBeUndefined()
    await Effect.runPromise(m.close())
  }
  const { m } = await newPlacedLLM()
  m.d.gpuPool = new GPUPool({
    reserve: RESERVE_BYTES,
    // freed by something else since planning
    sample: () => Effect.succeed([{ index: 0, name: "", freeBytes: GIB, totalBytes: 24 * GIB }]),
    nvidiaPresent: () => true
  })
  const err = await failureOf(m, MODEL_A)
  expect(err).toBeInstanceOf(AdmissionError)
  expect(err instanceof AdmissionError && [err.poolId, err.permanent]).toEqual(["gpu:0", false])
  expect(m.running().modelId).toBe("")
}, 30_000)

// A host that is not unified: the planner and admission must give one figure for a CPU load.
const cpuHost = (availGiB: number, capacityGiB = 16): HostProvider => ({
  topology: () => ({ unified: false, systemCapacity: capacityGiB * GIB, gpuWorkingSetBytes: 0 }),
  snapshot: Effect.succeed({ available: availGiB * GIB, pressure: "normal" }),
  footprint: () => Effect.succeed(undefined)
})

const cpuLLM = async (host: HostProvider) => {
  const mem: Controller = controller(host)
  const f = await newTestLLM(mem)
  const p = primary(f.m.d.catalog.byId(MODEL_B)!)!
  writeMoEGGUF(join(f.models, p.filename), p.expectedSizeBytes)
  f.m.setPlacementSource(
    await run(
      hostPlacement({
        store: f.store,
        deviceId: "test",
        platform: CPU_ONLY,
        memory: mem,
        gpus: () => Effect.succeed([])
      })
    )
  )
  return f.m
}

const preview = (m: LLM) => run(Effect.result(m.previewPlacement(MODEL_B, { mode: AUTO })))

test("TestCPUPlanReportsTheAdmissionFigure", async () => {
  const m = await cpuLLM(cpuHost(60))
  const r = await preview(m)
  if (Result.isFailure(r)) throw r.failure
  const p = r.success.placement
  expect(p?.gpuLayers).toBe(0)
  const want = (await Effect.runPromise(m.admissionDemand(m.d.catalog.byId(MODEL_B), r.success))).hostBytes
  expect(p?.hostBytes).toBe(want)
  const gb = (want / GIB).toFixed(1).replace(/0+$/, "").replace(/\.$/, "")
  expect(p?.note).toContain(gb)
}, 30_000)

test("TestCPUPlanRefusalNamesTheReserve", async () => {
  const m = await cpuLLM(cpuHost(9))
  const r = await preview(m)
  expect(Result.isFailure(r) && r.failure.message).toContain("after keeping 8.0 GB for your computer")
}, 30_000)

test("TestCPUPlanCountsWhatAdmissionCounts", async () => {
  const m = await cpuLLM(cpuHost(8 + 3 + 0.5))
  expect(Result.isFailure(await preview(m))).toBe(true)
}, 30_000)

test("TestNextLoadBytesIsAdmissionsFigure", async () => {
  const m = await cpuLLM(cpuHost(60))
  const need = await Effect.runPromise(m.nextLoadBytes(MODEL_B))
  const r = await preview(m)
  if (Result.isFailure(r)) throw r.failure
  const want = (await Effect.runPromise(m.admissionDemand(m.d.catalog.byId(MODEL_B), r.success))).hostBytes
  expect(need).toBe(want)
}, 30_000)

test("TestCPUPlanOnASmallComputerIsTooLarge", async () => {
  const m = await cpuLLM(cpuHost(9, 10))
  const r = await preview(m)
  expect(Result.isFailure(r) && r.failure instanceof PlacementError && r.failure.code).toBe("model_too_large")
}, 30_000)

test("TestCPUOnlyScalingReachesThePlan", async () => {
  const m = await cpuLLM(cpuHost(15))
  m.d.memoryGB = 16
  m.setConfig({ ...emptyConfig(), host: "127.0.0.1", port: 1, ctxSize: 131072, ctxMode: "auto", parallel: "auto" })
  const plan = await run(m.plan(MODEL_B))
  expect(plan.ctxSize).toBeLessThanOrEqual(16384)
  expect(plan.parallel.slots).toBe(1)
  const need = await Effect.runPromise(m.nextLoadBytes(MODEL_B))
  expect(need).toBe((await Effect.runPromise(m.admissionDemand(m.d.catalog.byId(MODEL_B), plan))).hostBytes)
}, 30_000)
