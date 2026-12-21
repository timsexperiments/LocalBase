// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/placement/check_test.go
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { check, lastLines } from "../../src/placement/check.ts"
import {
  AUTO,
  CPU_ONLY,
  CUSTOM,
  DISCRETE,
  PlacementError,
  resolve,
  UNIFIED,
  WORKSPACE_BYTES,
  type Device,
  type Plan
} from "../../src/placement/placement.ts"
import { denseModel, GIB, isCode, loadGptoss, MIB, ok, TESTDATA } from "./fixtures.ts"

/** The qualified GPT-OSS-20B plan: experts of layers 0-3 on host. */
const planN4 = (): Plan => {
  const { model } = loadGptoss()
  const dev: Device = {
    platform: DISCRETE,
    freeVram: 11899 * MIB,
    hostAvailable: 64 * GIB,
    cpuMoe: true,
    gpuLayers: true
  }
  return ok(resolve(model, 1721303040, dev, { mode: CUSTOM, cpuMoeLayers: 4 }))
}

/** llama-server's startup lines: overrides for the given tensors, the offload count and the compute buffers. */
const syntheticLog = (
  overrides: ReadonlyMap<string, string>,
  offloaded: number,
  total: number,
  cudaComputeMiB: number
): Uint8Array => {
  let b = "0.00.100.000 I build: b11671 (ba3c05f71) with cc for x86_64\n"
  for (const [name, buft] of overrides) {
    b += `0.00.200.000 I tensor ${name} (2880 x 2880 x 32 mxfp4) buffer type overridden to ${buft}\n`
  }
  b += `0.00.351.819 I load_tensors: offloaded ${offloaded}/${total} layers to GPU\n`
  // llama.cpp reserves twice; the last report counts.
  b += "0.00.360.781 I sched_reserve:      CUDA0 compute buffer size =     0.00 MiB\n"
  b += `0.00.891.423 I sched_reserve:      CUDA0 compute buffer size = ${cudaComputeMiB.toFixed(2).padStart(8)} MiB\n`
  b += "0.00.891.423 I sched_reserve:  CUDA_Host compute buffer size =     6.52 MiB\n"
  return new TextEncoder().encode(b)
}

const experts = (p: Plan, buft: string) => new Map(p.hostExperts.map((n) => [n, buft]))

const mismatch = (r: PlacementError | undefined) => isCode(r, "placement_mismatch")

const concat = (...parts: ReadonlyArray<Uint8Array>) => Buffer.concat(parts)
const raw = (...bytes: ReadonlyArray<number>) => Uint8Array.from(bytes)
const text = (s: string) => new TextEncoder().encode(s)

const tenLayerPlan = (gpuLayers: number) =>
  ok(
    resolve(
      denseModel(10, 100 * MIB),
      100 * MIB,
      { platform: DISCRETE, freeVram: 8 * GIB, hostAvailable: 8 * GIB, cpuMoe: true, gpuLayers: true },
      { mode: CUSTOM, gpuLayers }
    )
  )

describe("placement check", () => {
  test("accepts host experts", () => {
    const p = planN4()
    expect(p.hostExperts.length).toBe(24)
    for (const buft of ["CPU", "CPU_Mapped", "CUDA_Host"]) {
      expect(check(syntheticLog(experts(p, buft), 25, 25, 200), p)).toBeUndefined()
    }
  })

  test("rejects device experts", () => {
    const p = planN4()
    const o = experts(p, "CPU")
    o.set("blk.2.ffn_gate_exps.weight", "CUDA0")
    const err = check(syntheticLog(o, 25, 25, 200), p)
    expect(mismatch(err)).toBe(true)
    expect(err!.message).toContain("blk.2.ffn_gate_exps.weight")
    expect(err!.message).toContain("CUDA0")
  })

  test("rejects missing and extra experts", () => {
    const p = planN4()
    let o = experts(p, "CPU")
    o.delete("blk.3.ffn_up_exps.bias")
    let err = check(syntheticLog(o, 25, 25, 200), p)
    expect(mismatch(err)).toBe(true)
    expect(err!.message).toContain("blk.3.ffn_up_exps.bias")
    o = experts(p, "CPU")
    o.set("blk.4.ffn_down_exps.weight", "CPU") // layer 4 was planned on the GPU
    err = check(syntheticLog(o, 25, 25, 200), p)
    expect(mismatch(err)).toBe(true)
    expect(err!.message).toContain("blk.4.ffn_down_exps.weight")
  })

  // Go compares the raw bytes of both sides; a non-ASCII name is the same name in the plan and the log.
  test("accepts host experts with non-ASCII names", () => {
    const base = denseModel(2, 100 * MIB)
    const name = "blk.0.ffn_up_exps.wéight"
    const m = { ...base, tensors: [...base.tensors, { name, dims: [MIB / 4], type: 0 }] }
    const p = ok(
      resolve(
        m,
        MIB,
        { platform: DISCRETE, freeVram: 8 * GIB, hostAvailable: 8 * GIB, cpuMoe: true, gpuLayers: true },
        { mode: CUSTOM, cpuMoeLayers: 1 }
      )
    )
    expect(p.hostExperts).toEqual([name])
    const log = (buft: string) => syntheticLog(new Map([[name, buft]]), p.gpuLayers, p.totalLayers, 200)
    expect(check(log("CPU"), p)).toBeUndefined()
    const err = check(log("CUDA0"), p)
    expect(mismatch(err)).toBe(true)
    expect(err!.message).toContain(`${name} on CUDA0`)
  })

  test("layers and workspace", () => {
    const p = tenLayerPlan(5)
    const none = new Map<string, string>()
    expect(check(syntheticLog(none, 5, 11, 250), p)).toBeUndefined()
    let err = check(syntheticLog(none, 7, 11, 250), p)
    expect(mismatch(err)).toBe(true)
    expect(err!.message).toContain("7")
    // The planned workspace is 256 MiB; up to 10% or 64 MiB over is allowed.
    expect(check(syntheticLog(none, 5, 11, 300), p)).toBeUndefined()
    err = check(syntheticLog(none, 5, 11, 512), p)
    expect(mismatch(err)).toBe(true)
    expect(err!.message).toContain("512")
    expect(err!.message).toContain("256")
    expect(mismatch(check(text("no startup lines\n"), p))).toBe(true)
  })

  // The log is bytes: invalid UTF-8 neither throws nor hides the lines around it.
  test("invalid UTF-8", () => {
    const p = planN4()
    const log = concat(
      raw(0xff, 0xfe),
      text(" garbage "),
      raw(0xc3, 0x28, 0x0a),
      syntheticLog(experts(p, "CPU"), 25, 25, 200),
      raw(0x80, 0x81),
      text(" trailing\n")
    )
    expect(check(log, p)).toBeUndefined()
    const bad = experts(p, "CPU")
    bad.set("blk.0.ffn_down_exps.weight", "CUDA0")
    expect(mismatch(check(concat(raw(0xff, 0x0a), syntheticLog(bad, 25, 25, 200)), p))).toBe(true)
  })

  // A full-GPU plan checks nothing about experts and accepts its own log.
  test("full GPU", () => {
    const p = ok(
      resolve(
        denseModel(10, 100 * MIB),
        100 * MIB,
        { platform: DISCRETE, freeVram: 8 * GIB, hostAvailable: 8 * GIB, cpuMoe: true, gpuLayers: true },
        { mode: AUTO }
      )
    )
    expect(check(syntheticLog(new Map(), 11, 11, 200), p)).toBeUndefined()
  })

  const bare = (fields: Partial<Plan>): Plan => ({
    mode: AUTO,
    platform: DISCRETE,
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
    ...fields
  })

  // Real llama-server CUDA startup lines, a dense 32-layer model fully on the GPU.
  test("real log lines", () => {
    const log = readFileSync(join(TESTDATA, "cuda-startup-lines.log"))
    expect(check(log, bare({ gpuLayers: 33, totalLayers: 33, workspaceBytes: WORKSPACE_BYTES }))).toBeUndefined()
    expect(mismatch(check(log, bare({ gpuLayers: 20, totalLayers: 33, workspaceBytes: WORKSPACE_BYTES })))).toBe(true)
    // the real 36.52 MiB buffer exceeds a 0 MiB plan by less than 64 MiB
    expect(check(log, bare({ gpuLayers: 33, totalLayers: 33, workspaceBytes: 0 }))).toBeUndefined()
  })

  // A CPU-only build has no GPU to report on and prints no offload line.
  test("a CPU plan needs no offload line", () => {
    const p = ok(
      resolve(denseModel(10, 100 * MIB), 100 * MIB, { platform: CPU_ONLY, hostAvailable: 8 * GIB }, { mode: AUTO })
    )
    expect(p.gpuLayers).toBe(0)
    expect(check(text("main: Available devices: (none)\nmain: model loaded\n"), p)).toBeUndefined()
    // A report that contradicts the plan still fails.
    expect(mismatch(check(syntheticLog(new Map(), 5, 11, 0), p))).toBe(true)
  })

  // Fail closed stays for a plan that puts layers on the GPU: its build must report.
  test("a GPU plan still needs the offload line", () => {
    const err = check(text("no report here\n"), tenLayerPlan(5))
    expect(mismatch(err)).toBe(true)
    expect(err!.message).toContain("did not report")
  })

  // Lines from a real run: llama-server 0.7.0-dev build 11671, Metal, -ngl 20 -lv 4.
  test("real verbosity four lines", () => {
    const log = readFileSync(join(TESTDATA, "metal-20of29-lv4.log"))
    const p = bare({ platform: UNIFIED, gpuLayers: 20, totalLayers: 29, args: ["-ngl", "20"] })
    expect(check(log, p)).toBeUndefined()
    expect(mismatch(check(log, { ...p, gpuLayers: 29 }))).toBe(true)
  })

  test("refusal on a machine with no GPU gives no GPU advice", () => {
    const m = denseModel(10, 100 * MIB)
    let r = resolve(
      m,
      100 * MIB,
      { platform: CPU_ONLY, hostAvailable: MIB, keptBytes: 8 * GIB, capacityBytes: 64 * GIB },
      { mode: AUTO }
    )
    expect(isCode(r, "placement_does_not_fit")).toBe(true)
    if (!(r instanceof PlacementError)) throw new Error("want a PlacementError")
    const message = r.message
    expect(message).not.toContain("GPU")
    expect(message).toContain("Close other applications")
    r = resolve(
      m,
      100 * MIB,
      {
        platform: DISCRETE,
        gpuCount: 1,
        gpuLayers: true,
        hostAvailable: MIB,
        freeVram: 8 * GIB,
        capacityBytes: 64 * GIB
      },
      { mode: "cpu" }
    )
    expect(r instanceof PlacementError && r.message.includes("GPU")).toBe(true)
  })

  // Even idle it cannot fit: a different code, and the numbers and what to do.
  test("a refusal that no wait can clear is too large", () => {
    const m = { ...denseModel(10, 100 * MIB), hostExtraBytes: 7 * GIB }
    const r = resolve(
      m,
      100 * MIB,
      { platform: CPU_ONLY, hostAvailable: 7 * GIB, keptBytes: 8 * GIB, capacityBytes: 15 * GIB },
      { mode: AUTO }
    )
    expect(isCode(r, "model_too_large")).toBe(true)
    if (!(r instanceof PlacementError)) throw new Error("want a PlacementError")
    const message = r.message
    for (const want of ["15.0 GB", "8.0 GB", "7.0 GB", "smaller model", "context", "memory.systemReserve"]) {
      expect(message).toContain(want)
    }
    expect(message).not.toContain("GPU")
  })
})

describe("lastLines", () => {
  test("keeps the tail and replaces each run of invalid bytes once", () => {
    expect(lastLines(text("a\nb\nc\n\n"), 2)).toBe("b\nc")
    expect(lastLines(text("a\nb"), 5)).toBe("a\nb")
    expect(lastLines(concat(text("x"), raw(0xff, 0xfe), text("y\n")), 1)).toBe("x�y")
    expect(lastLines(concat(raw(0xc3, 0x28)), 1)).toBe("�(")
    expect(lastLines(text("é ✓"), 1)).toBe("é ✓")
  })
})
