// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// A load's CPU/GPU placement, its check against the backend's startup lines, and its memory figure.
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { join } from "node:path"
import { primary } from "../../src/catalog/spec.ts"
import { AdmissionError } from "../../src/memory/admission.ts"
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
import { hostPlacement } from "../../src/runtime/hostPlacement.ts"
import type { LLM } from "../../src/runtime/llm.ts"
import { planArgs } from "../../src/runtime/plan.ts"
import { setEnv } from "../effects.ts"
import { ensureFakeBackend } from "../fixture.ts"
import { nvidiaGpu, vulkanGpus } from "../memory/gpus.ts"
import { writeMoEGGUF } from "../placement/placementtest.ts"
import { controller, failureOf, MODEL_A, MODEL_B, newTestLLM, NO_ENGINE, run, StepHost, use } from "./llmtest.ts"

/** The test runtime with MODEL_A a mixture of experts, on a GPU whose free memory is just short of all of it. */
const onSmallGPU = async (mode: Request["mode"] = AUTO) => {
  const { m, models } = await newTestLLM(controller(new StepHost(50)))
  const { filename, expectedSizeBytes } = primary(m.d.catalog.byId(MODEL_A)!)!
  writeMoEGGUF(join(models, filename), expectedSizeBytes)
  const gpu = { free: expectedSizeBytes + WORKSPACE_BYTES + RESERVE_BYTES }
  const device = (): Device => ({
    ...{ platform: DISCRETE, freeVram: gpu.free, hostAvailable: 64 * GIB, cpuMoe: true, gpuLayers: true }
  })
  m.setPlacementSource({ request: () => Effect.succeed({ mode }), device: () => Effect.sync(device) })
  return { m, gpu }
}

test("experts that do not fit on the GPU go to the CPU, and a load keeps its placement", async () => {
  const { m, gpu } = await onSmallGPU()
  expect(await use(m, MODEL_A)).toBeUndefined()
  const plan = m.running().plan!
  expect(plan.placement).toMatchObject({ cpuMoeLayers: 1, args: ["--n-cpu-moe", "1"] })
  expect(plan.placement!.gpuLayers).toBe(plan.placement!.totalLayers)
  expect(plan.placedAt).toBeGreaterThan(0)
  expect(planArgs(plan, false)).toContain("--n-cpu-moe")
  gpu.free = 2 ** 40
  expect(await use(m, MODEL_A)).toBeUndefined()
  expect(m.running().plan!.placement).toBe(plan.placement)
}, 30_000)

test.each([
  ["layers on another device than planned", { GGML_FAKE_PLACEMENT_BUG: "cuda0" }, AUTO, "placement_mismatch"],
  ["more compute memory than planned", { GGML_FAKE_COMPUTE_MIB: "900" }, AUTO, "placement_mismatch"],
  ["only the GPU, which cannot hold it", {}, GPU, "placement_does_not_fit"]
])(
  "a load is refused, never placed another way: %s",
  async (_, env, mode, code) => {
    setEnv(env)
    const { m } = await onSmallGPU(mode)
    expect(await use(m, MODEL_A)).toMatchObject({ code })
    expect(m.running().modelId).toBe("")
  },
  30_000
)

test("a GPU whose memory was taken since planning refuses the load for now", async () => {
  const poolWith = (freeBytes: number) =>
    new GPUPool({
      reserve: RESERVE_BYTES,
      sample: () => Effect.succeed([{ ...nvidiaGpu(0), freeBytes, totalBytes: 24 * GIB }]),
      nvidiaPresent: () => true
    })
  const { m, gpu } = await onSmallGPU()
  m.d.gpuPool = poolWith(GIB)
  const refused = await use(m, MODEL_A)
  expect(refused).toBeInstanceOf(AdmissionError)
  expect(refused).toMatchObject({ poolId: "gpu:0", permanent: false })
  m.d.gpuPool = poolWith(gpu.free)
  expect(await use(m, MODEL_A)).toBeUndefined()
}, 30_000)

const withoutGPU = async (availableGiB: number, capacityGiB = 16, bypass = false) => {
  const host: HostProvider = {
    topology: () => ({ unified: false, systemCapacity: capacityGiB * GIB, gpuWorkingSetBytes: 0 }),
    snapshot: Effect.succeed({ available: availableGiB * GIB, pressure: "normal" }),
    footprint: () => Effect.succeed(undefined),
    gpus: Effect.succeed([])
  }
  const memory = controller(host, false, bypass)
  const { m, models, store } = await newTestLLM(memory)
  const { filename, expectedSizeBytes } = primary(m.d.catalog.byId(MODEL_B)!)!
  writeMoEGGUF(join(models, filename), expectedSizeBytes)
  m.setPlacementSource(await run(hostPlacement({ store, deviceId: "test", platform: CPU_ONLY, memory, ...NO_ENGINE })))
  return m
}

const preview = (m: LLM) => m.previewPlacement(MODEL_B, { mode: AUTO })

test("without a GPU the plan, its note, the next load and admission give one figure", async () => {
  const m = await withoutGPU(60)
  const plan = await run(preview(m))
  const admitted = (await run(m.admissionDemand(m.d.catalog.byId(MODEL_B), plan))).hostBytes
  expect(plan.placement).toMatchObject({ gpuLayers: 0, hostBytes: admitted })
  expect(plan.placement!.note).toContain(String(Number((admitted / GIB).toFixed(1))))
  expect(await run(m.nextLoadBytes(MODEL_B))).toBe(admitted)
}, 30_000)

test.each([
  ["what is left after the reserve", 9, 16, "after keeping 8.0 GiB for your computer", "placement_does_not_fit"],
  ["what admission also counts", 8 + 3 + 0.5, 16, "", "placement_does_not_fit"],
  ["the computer", 9, 10, "", "model_too_large"]
])(
  "without a GPU a model larger than %s is refused",
  async (_, available, capacity, says, code) => {
    const refused = await failureOf(preview(await withoutGPU(available, capacity)))
    expect(refused).toBeInstanceOf(PlacementError)
    expect(refused).toMatchObject({ code })
    expect(refused!.message).toContain(says)
  },
  30_000
)

test("--bypass-memory-check loads a model larger than the memory without a GPU", async () => {
  const m = await withoutGPU(9, 10, true)
  expect((await run(preview(m))).placement).toMatchObject({ gpuLayers: 0 })
  expect(await use(m, MODEL_B)).toBeUndefined()
}, 30_000)

test("an NVIDIA GPU the engine can't use leaves the CPU, and says what is missing", async () => {
  const gpu = nvidiaGpu(0)
  const gpus = Effect.succeed([gpu])
  const host = Object.assign(new StepHost(50), { gpus })
  host.topology = () => ({ unified: false, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 0 })
  const on = async (listed: string) => {
    const memory = controller(host)
    setEnv({ GGML_FAKE_GPUS: listed })
    const { m, models, store } = await newTestLLM(memory, { gpus })
    const { filename, expectedSizeBytes } = primary(m.d.catalog.byId(MODEL_B)!)!
    writeMoEGGUF(join(models, filename), expectedSizeBytes)
    const engine = { runtimesDir: "", llamaServer: ensureFakeBackend() }
    m.setPlacementSource(await run(hostPlacement({ store, deviceId: "test", platform: DISCRETE, memory, ...engine })))
    return m
  }
  const without = await on("")
  // MODEL_A has no placement of its own, as an embedding model hasn't.
  for (const model of [MODEL_A, MODEL_B]) expect(await use(without, model)).toBeUndefined()
  const { placement } = without.running().plan!
  expect(placement).toMatchObject({ platform: CPU_ONLY, gpuLayers: 0, args: ["-ngl", "0"] })
  expect(placement!.note).toContain(`can't use ${gpu.name}. To run models on it, install NVIDIA's Vulkan driver`)
  const refused = await failureOf(without.previewPlacement(MODEL_B, { mode: GPU }))
  expect(refused!.message).toContain("install NVIDIA's Vulkan driver")

  const listed = await on(vulkanGpus(gpu))
  expect(await use(listed, MODEL_B)).toBeUndefined()
  expect(listed.running().plan!.placement).toMatchObject({ platform: DISCRETE, gpuLayers: placement!.totalLayers })
}, 30_000)

test("without a GPU the runtime plans a smaller context", async () => {
  const m = await withoutGPU(15)
  m.d.memoryGB = 16
  m.setConfig({ ...m.config(), ctxSize: 131072, parallel: "auto" })
  const plan = await run(m.plan(MODEL_B))
  expect(plan.ctxSize).toBeLessThanOrEqual(16384)
  expect(plan.parallel.slots).toBe(1)
}, 30_000)
