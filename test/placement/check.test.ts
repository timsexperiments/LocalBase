// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Whether llama-server's own startup lines show the plan it was given. */
import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { check, lastLines } from "../../src/placement/check.ts"
import {
  AUTO,
  CUSTOM,
  DISCRETE,
  type Plan,
  type PlacementError,
  UNIFIED,
  WORKSPACE_BYTES
} from "../../src/placement/placement.ts"
import { cpuOnly, denseModel, GIB, gptoss, gpu, MIB, planOf, TESTDATA } from "./placementtest.ts"

const bytes = (...parts: ReadonlyArray<string | ReadonlyArray<number>>) =>
  Buffer.concat(parts.map((p) => Buffer.from(p)))

interface Startup {
  readonly offloaded: number
  readonly total: number
  readonly workspaceMiB?: number
  /** The buffer each overridden tensor went to. */
  readonly tensors?: Readonly<Record<string, string>>
}

/** llama-server's startup lines. It reserves its workspace twice; the last report counts. */
const startup = ({ offloaded, total, workspaceMiB = 200, tensors = {} }: Startup) =>
  bytes(
    [
      "0.00.100.000 I build: b11671 (ba3c05f71) with cc for x86_64",
      ...Object.entries(tensors).map(
        ([name, buffer]) => `0.00.200.000 I tensor ${name} (2880 x 2880 x 32 mxfp4) buffer type overridden to ${buffer}`
      ),
      `0.00.351.819 I load_tensors: offloaded ${offloaded}/${total} layers to GPU`,
      "0.00.360.781 I sched_reserve:      CUDA0 compute buffer size =     0.00 MiB",
      `0.00.891.423 I sched_reserve:      CUDA0 compute buffer size = ${workspaceMiB.toFixed(2).padStart(8)} MiB`,
      "0.00.891.423 I sched_reserve:  CUDA_Host compute buffer size =     6.52 MiB\n"
    ].join("\n")
  )

/** The refusal's text, or undefined when the log shows the plan. */
const mismatch = (log: Uint8Array, plan: Plan): string | undefined => {
  const refused: PlacementError | undefined = check(log, plan)
  if (refused !== undefined) expect(refused.code).toBe("placement_mismatch")
  return refused?.message
}

describe("experts kept on the CPU", () => {
  const plan = planOf(gptoss().model, 1_721_303_040, gpu(11_899 * MIB), { mode: CUSTOM, cpuMoeLayers: 4 })
  const log = (over: Record<string, string | undefined> = {}, buffer = "CPU") => {
    const placed = { ...Object.fromEntries(plan.hostExperts.map((name) => [name, buffer])), ...over }
    const tensors = Object.fromEntries(Object.entries(placed).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]])))
    return startup({ offloaded: 25, total: 25, tensors })
  }

  test.each(["CPU", "CPU_Mapped", "CUDA_Host"])("may be in a %s buffer", (buffer) => {
    expect(plan.hostExperts).toHaveLength(24)
    expect(mismatch(log({}, buffer), plan)).toBeUndefined()
  })

  test.each([
    ["one on the GPU", "blk.2.ffn_gate_exps.weight", "CUDA0", "blk.2.ffn_gate_exps.weight on CUDA0"],
    ["one not reported", "blk.3.ffn_up_exps.bias", undefined, "blk.3.ffn_up_exps.bias"],
    ["one the plan has on the GPU", "blk.4.ffn_down_exps.weight", "CPU", "blk.4.ffn_down_exps.weight"]
  ])("are not where they should be with %s", (_, tensor, buffer, says) => {
    expect(mismatch(log({ [tensor]: buffer }), plan)).toContain(says)
  })

  test("are found among bytes that are not UTF-8", () => {
    const noise = (log: Uint8Array) => bytes([0xff, 0xfe], " garbage ", [0xc3, 0x28, 0x0a], [...log], [0x80], "end\n")
    expect(mismatch(noise(log()), plan)).toBeUndefined()
    expect(mismatch(noise(log({ "blk.0.ffn_down_exps.weight": "CUDA0" })), plan)).toContain("blk.0.ffn_down_exps")
  })

  test("may have names beyond ASCII", () => {
    const name = "blk.0.ffn_up_exps.wéight"
    const m = denseModel(2, 100 * MIB, { name, dims: [MIB / 4], type: 0 })
    const p = planOf(m, MIB, gpu(8 * GIB), { mode: CUSTOM, cpuMoeLayers: 1 })
    const at = (buffer: string) =>
      startup({ offloaded: p.gpuLayers, total: p.totalLayers, tensors: { [name]: buffer } })
    expect([mismatch(at("CPU"), p), mismatch(at("CUDA0"), p)]).toEqual([
      undefined,
      expect.stringContaining(`${name} on CUDA0`)
    ])
  })
})

const tenLayers = (gpuLayers: number) => planOf(denseModel(), 100 * MIB, gpu(8 * GIB), { mode: CUSTOM, gpuLayers })
const onCPU = planOf(denseModel(), 100 * MIB, cpuOnly(), { mode: AUTO })

test.each<[string, Plan, Uint8Array, ReadonlyArray<string> | undefined]>([
  ["the planned layers", tenLayers(5), startup({ offloaded: 5, total: 11 }), undefined],
  ["other layers", tenLayers(5), startup({ offloaded: 7, total: 11 }), ["7"]],
  [
    "a workspace a little over the planned one",
    tenLayers(5),
    startup({ offloaded: 5, total: 11, workspaceMiB: 300 }),
    undefined
  ],
  [
    "a workspace far over the planned one",
    tenLayers(5),
    startup({ offloaded: 5, total: 11, workspaceMiB: 512 }),
    ["512", "256"]
  ],
  ["no report, with layers planned on a GPU", tenLayers(5), bytes("no report here\n"), ["did not report"]],
  ["no report, with none planned there", onCPU, bytes("main: Available devices: (none)\n"), undefined],
  ["layers on a GPU, with none planned there", onCPU, startup({ offloaded: 5, total: 11, workspaceMiB: 0 }), ["5"]]
])("a log with %s is judged by the plan", (_, plan, log, says) => {
  const told = mismatch(log, plan)
  if (says === undefined) expect(told).toBeUndefined()
  else for (const part of says) expect(told).toContain(part)
})

const bare = (fields: Partial<Plan>): Plan => ({
  ...{ mode: AUTO, platform: DISCRETE, pool: "", gpuLayers: 0, totalLayers: 0, cpuMoeLayers: 0, hostTensors: 0 },
  ...{ hostLayers: [], gpuBytes: 0, hostBytes: 0, kvBytes: 0, workspaceBytes: 0, reserveBytes: 0, freeVramBytes: 0 },
  ...{ args: [], note: "", hostExperts: [] },
  ...fields
})

test.each([
  ["cuda-startup-lines.log", bare({ gpuLayers: 33, totalLayers: 33, workspaceBytes: WORKSPACE_BYTES }), 20],
  ["metal-20of29-lv4.log", bare({ platform: UNIFIED, gpuLayers: 20, totalLayers: 29, args: ["-ngl", "20"] }), 29]
])("a real log, %s, shows its own plan and no other", (name, plan, otherLayers) => {
  const log = fs.readFileSync(join(TESTDATA, name))
  expect(mismatch(log, plan)).toBeUndefined()
  expect(mismatch(log, { ...plan, gpuLayers: otherLayers })).toBeDefined()
})

test("the last lines of a log are kept, each run of invalid bytes replaced once", () => {
  expect(lastLines(bytes("a\nb\nc\n\n"), 2)).toBe("b\nc")
  expect(lastLines(bytes("a\nb"), 5)).toBe("a\nb")
  expect(lastLines(bytes("é x", [0xff, 0xfe], "y\n"), 1)).toBe("é x\ufffdy")
  expect(lastLines(bytes([0xc3, 0x28]), 1)).toBe("\ufffd(")
})
