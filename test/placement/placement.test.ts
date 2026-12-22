// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Where a model's layers and experts go on a device, and what is refused. */
import { expect, test } from "bun:test"
import { join } from "node:path"
import { kvCacheBytes } from "../../src/gguf/gguf.ts"
import {
  AUTO,
  CPU,
  CUSTOM,
  describe as describePlan,
  type Device,
  experts,
  gib,
  GPU,
  loadModel,
  type Model,
  PlacementError,
  planJSON,
  type Request,
  resolve,
  tensorBytes,
  UNIFIED
} from "../../src/placement/placement.ts"
import { run } from "../effects.ts"
import { tempDir } from "../tempDirs.ts"
import { cpuOnly, denseModel, GIB, gptoss, gpu, MIB, planOf, writeMoEGGUF } from "./placementtest.ts"

const KV = 100 * MIB

const refusalOf = (m: Model, kv: number, device: Device, request: Request): PlacementError => {
  const refused = resolve(m, kv, device, request)
  if (refused instanceof PlacementError) return refused
  throw new Error(`placed: ${JSON.stringify(planJSON(refused))}`)
}

test.each([
  [5120, 76_873_728, 1],
  [9216, 130_351_104, 1],
  [17408, 237_305_856, 1],
  [33792, 451_215_360, 1],
  [66560, 879_034_368, 2],
  [131072, 1_721_303_040, 4]
])("GPT-OSS-20B with %i tokens of context keeps every layer on the GPU and few experts off it", (ctx, kv, onHost) => {
  const { model: m, geometry } = gptoss()
  const device = gpu(11_899 * MIB)
  expect(kvCacheBytes(geometry, ctx, 1, "q8_0", "q8_0")).toBe(kv)
  const p = planOf(m, kv, device, { mode: AUTO })
  expect([p.cpuMoeLayers, p.gpuLayers]).toEqual([onHost, p.totalLayers])
  expect(p.gpuBytes + p.reserveBytes).toBeLessThanOrEqual(device.freeVram!)
  expect(refusalOf(m, kv, device, { mode: GPU }).code).toBe("placement_does_not_fit")
})

test("a device whose memory check is bypassed is refused only what it can't do", () => {
  const { model: m } = gptoss()
  const device = { ...gpu(GIB), ignoreMemory: true }
  expect(planOf(m, KV, device, { mode: GPU })).toMatchObject({ gpuLayers: m.layers + 1 })
  expect(planOf(m, KV, { ...device, hostAvailable: 0, gpuLayers: false }, { mode: AUTO }).gpuLayers).toBe(m.layers + 1)
  expect(refusalOf(m, KV, { ...device, gpuCount: 2 }, { mode: GPU }).code).toBe("placement_unsupported")
  expect(refusalOf(m, KV, { ...device, cpuMoe: false }, { mode: CUSTOM, cpuMoeLayers: 1 }).code).toBe(
    "placement_unsupported"
  )
})

test("a chosen number of layers keeps exactly their experts on the CPU", () => {
  const { model: m } = gptoss()
  const all = experts(m.tensors)
  expect([all.tensors, all.byLayer.size, new Set(all.byLayer.values())]).toEqual([144, 24, new Set([424_120_320])])
  expect(planOf(m, 1_721_303_040, gpu(11_899 * MIB), { mode: CUSTOM, cpuMoeLayers: 4 })).toMatchObject({
    ...{ hostBytes: 1_696_481_280, hostTensors: 24, hostLayers: [0, 1, 2, 3], args: ["--n-cpu-moe", "4"] }
  })
})

test.each([
  ["MXFP4", [2880, 2880, 32], 39, 141_004_800],
  ["F32", [2880, 32], 0, 368_640],
  ["Q4_K", [4096, 2880], 12, 6_635_520],
  ["Q8_0", [512], 8, 544]
])("a tensor of %s takes its blocks' bytes", (_, dims, type, bytes) => {
  expect(tensorBytes({ name: "", dims, type })).toEqual([bytes, true])
})

test("a tensor of an unknown type has no known size", () => {
  expect(tensorBytes({ name: "", dims: [4], type: 999 })[1]).toBe(false)
})

test("a dense model that does not fit keeps some layers on the CPU, unless the GPU is asked for", () => {
  const m = denseModel()
  const place = (vramMiB: number, request: Request) => planOf(m, KV, gpu(vramMiB * MIB), request)
  const whole = place(2000, { mode: AUTO })
  expect([whole.gpuLayers, whole.args]).toEqual([whole.totalLayers, []])
  const split = place(1500, { mode: AUTO })
  expect(split.gpuLayers).toBeGreaterThan(0)
  expect(split.gpuLayers).toBeLessThan(split.totalLayers)
  expect(split.gpuBytes + split.reserveBytes).toBeLessThanOrEqual(1500 * MIB)
  expect(split.hostBytes).toBeGreaterThan(0)
  expect(place(1500, { mode: CPU })).toMatchObject({ gpuLayers: 0, args: ["-ngl", "0"] })
  place(300, { mode: AUTO })
  expect(refusalOf(m, KV, gpu(1500 * MIB), { mode: GPU }).code).toBe("placement_does_not_fit")
})

test("unified memory plans no VRAM, and takes only a number of layers", () => {
  const { model: m } = gptoss()
  const device: Device = { platform: UNIFIED, cpuMoe: true, gpuLayers: true }
  const auto = planOf(m, KV, device, { mode: AUTO })
  expect([auto.args, auto.gpuLayers, auto.note === ""]).toEqual([[], auto.totalLayers, false])
  expect(planOf(m, KV, device, { mode: CUSTOM, gpuLayers: 10 }).args).toEqual(["-ngl", "10"])
  expect(refusalOf(m, KV, device, { mode: CUSTOM, cpuMoeLayers: 2 }).code).toBe("placement_unsupported")
})

test.each<[string, Device, Request]>([
  [
    "experts on the CPU, of a backend without them",
    gpu(12 * GIB, { cpuMoe: false }),
    { mode: CUSTOM, cpuMoeLayers: 4 }
  ],
  ["GPU layers without a GPU", cpuOnly({ cpuMoe: true }), { mode: CUSTOM, gpuLayers: 4 }],
  ["the GPU without one", cpuOnly({ cpuMoe: true }), { mode: GPU }],
  ["experts on the CPU without a GPU", cpuOnly({ cpuMoe: true }), { mode: CUSTOM, cpuMoeLayers: 4 }],
  ["more layers than there are", gpu(12 * GIB), { mode: CUSTOM, cpuMoeLayers: 99 }],
  ["fewer layers than none", gpu(12 * GIB), { mode: CUSTOM, gpuLayers: -1 }],
  ["two GPUs", gpu(12 * GIB, { gpuCount: 2 }), { mode: AUTO }],
  ["a mode there is not", gpu(12 * GIB), { mode: "fastest" }]
])("%s is unsupported, and says so", (_, device, request) => {
  const refused = refusalOf(gptoss().model, KV, device, request)
  expect(refused.code).toBe("placement_unsupported")
  expect(refused.message).not.toBe("")
})

test("a dense model has no experts to keep on the CPU", () => {
  const refused = refusalOf(denseModel(), KV, gpu(8 * GIB), { mode: CUSTOM, cpuMoeLayers: 1 })
  expect(refused.code).toBe("placement_unsupported")
})

test("an offload is refused when the computer's own memory can't hold it", () => {
  const device = gpu(11_899 * MIB, { hostAvailable: GIB })
  expect(refusalOf(gptoss().model, 1_721_303_040, device, { mode: AUTO }).code).toBe("placement_does_not_fit")
})

test("a refusal gives advice that suits the computer", () => {
  const full = { hostAvailable: MIB, keptBytes: 8 * GIB, capacityBytes: 64 * GIB }
  const withoutGPU = refusalOf(denseModel(), KV, cpuOnly(full), { mode: AUTO })
  expect(withoutGPU.code).toBe("placement_does_not_fit")
  expect(withoutGPU.message).toContain("Close other applications")
  expect(withoutGPU.message).not.toContain("GPU")
  expect(refusalOf(denseModel(), KV, gpu(8 * GIB, full), { mode: CPU }).message).toContain("GPU")

  const never = refusalOf(
    { ...denseModel(), hostExtraBytes: 7 * GIB },
    KV,
    cpuOnly({ hostAvailable: 7 * GIB, keptBytes: 8 * GIB, capacityBytes: 15 * GIB }),
    { mode: AUTO }
  )
  expect(never.code).toBe("model_too_large")
  for (const says of ["15.0 GB", "8.0 GB", "7.0 GB", "smaller model", "context", "memory.systemReserve"]) {
    expect(never.message).toContain(says)
  }
  expect(never.message).not.toContain("GPU")
})

test("a plan asked for without a mode is automatic, and says what it does", () => {
  const p = planOf(denseModel(2, MIB), 0, cpuOnly(), { mode: "" })
  expect([p.mode, p.note]).toEqual([AUTO, describePlan(p, AUTO)])
})

test("GB figures round ties to even", () => {
  expect([0, GIB / 4, GIB / 2, (GIB * 3) / 4, 15 * GIB].map(gib)).toEqual([
    ...["0.0 GB", "0.2 GB", "0.5 GB", "0.8 GB", "15.0 GB"]
  ])
})

test("a model is read from its file's header and size", async () => {
  const path = join(tempDir(), "moe.gguf")
  writeMoEGGUF(path, 3 * GIB)
  const m = await run(loadModel(path, 2))
  expect([m.artifactBytes, m.layers, m.tensors.length]).toEqual([3 * GIB, 2, 5])
  expect(experts(m.tensors).byLayer.get(0)).toBe(GIB)
})
