// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/placement/placement_test.go
import { afterAll, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { kvCacheBytes } from "../../src/gguf/gguf.ts"
import {
  AUTO,
  CPU,
  CPU_ONLY,
  CUSTOM,
  describe as describePlan,
  DISCRETE,
  experts,
  gib,
  GPU,
  loadModel,
  planJSON,
  PlacementError,
  resolve,
  tensorBytes,
  UNIFIED,
  type Device,
  type Request
} from "../../src/placement/placement.ts"
import { denseModel, GIB, isCode, loadGptoss, MIB, ok } from "./fixtures.ts"
import { writeMoEGGUF } from "./placementtest.ts"

describe("placement", () => {
  // The planner reproduces the qualified GPT-OSS-20B offload from the header alone.
  test("GPT-OSS-20B golden", () => {
    const { model: m, geometry: g } = loadGptoss()
    const ex = experts(m.tensors)
    expect(ex.tensors).toBe(144)
    expect(ex.byLayer.size).toBe(24)
    for (const b of ex.byLayer.values()) expect(b).toBe(424120320)
    const dev: Device = {
      platform: DISCRETE,
      freeVram: 11899 * MIB,
      hostAvailable: 64 * GIB,
      cpuMoe: true,
      gpuLayers: true
    }
    for (const c of [
      { ctx: 5120, kv: 76873728, minN: 1 },
      { ctx: 9216, kv: 130351104, minN: 1 },
      { ctx: 17408, kv: 237305856, minN: 1 },
      { ctx: 33792, kv: 451215360, minN: 1 },
      { ctx: 66560, kv: 879034368, minN: 2 },
      { ctx: 131072, kv: 1721303040, minN: 4 }
    ]) {
      const kv = kvCacheBytes(g, c.ctx, 1, "q8_0", "q8_0")
      expect(kv).toBe(c.kv)
      const p = ok(resolve(m, kv, dev, { mode: AUTO }))
      expect([p.cpuMoeLayers, p.gpuLayers]).toEqual([c.minN, p.totalLayers])
      expect(p.gpuBytes + p.reserveBytes).toBeLessThanOrEqual(dev.freeVram!)
    }
    // The qualified fixed N = 4 for the whole ladder.
    const p = ok(resolve(m, 1721303040, dev, { mode: CUSTOM, cpuMoeLayers: 4 }))
    expect(p.hostBytes).toBe(1696481280)
    expect(p.hostTensors).toBe(24)
    expect(p.hostLayers).toEqual([0, 1, 2, 3])
    expect(p.args).toEqual(["--n-cpu-moe", "4"])
    // Full GPU does not fit at 4K: 11086 + 73 + 256 + 512 MiB > 11899 MiB.
    expect(isCode(resolve(m, 76873728, dev, { mode: GPU }), "placement_does_not_fit")).toBe(true)
  })

  // Tensor bytes follow ggml's block sizes.
  test("tensor bytes", () => {
    for (const c of [
      { t: { name: "", dims: [2880, 2880, 32], type: 39 }, want: 141004800 }, // MXFP4: 17 B per 32 values
      { t: { name: "", dims: [2880, 32], type: 0 }, want: 368640 }, // F32
      { t: { name: "", dims: [4096, 2880], type: 12 }, want: 6635520 }, // Q4_K: 144 B per 256
      { t: { name: "", dims: [512], type: 8 }, want: 544 } // Q8_0: 34 B per 32
    ]) {
      expect(tensorBytes(c.t)).toEqual([c.want, true])
    }
    expect(tensorBytes({ name: "", dims: [4], type: 999 })[1]).toBe(false)
  })

  // A dense model: auto offloads repeating layers (-ngl) when the whole model
  // does not fit; GPU-only never falls back; CPU-only is -ngl 0.
  test("dense placement", () => {
    const m = denseModel(10, 100 * MIB)
    let dev: Device = {
      platform: DISCRETE,
      freeVram: 2000 * MIB,
      hostAvailable: 8 * GIB,
      cpuMoe: true,
      gpuLayers: true
    }
    let p = ok(resolve(m, 100 * MIB, dev, { mode: AUTO }))
    expect(p.gpuLayers).toBe(p.totalLayers)
    expect(p.args).toEqual([])
    dev = { ...dev, freeVram: 1500 * MIB }
    p = ok(resolve(m, 100 * MIB, dev, { mode: AUTO }))
    expect(p.gpuLayers).toBeLessThan(p.totalLayers)
    expect(p.gpuLayers).toBeGreaterThan(0)
    expect(p.cpuMoeLayers).toBe(0)
    expect(p.gpuBytes + p.reserveBytes).toBeLessThanOrEqual(dev.freeVram!)
    expect(p.hostBytes).toBeGreaterThan(0)
    expect(isCode(resolve(m, 100 * MIB, dev, { mode: GPU }), "placement_does_not_fit")).toBe(true)
    p = ok(resolve(m, 100 * MIB, dev, { mode: CPU }))
    expect(p.gpuLayers).toBe(0)
    expect(p.args).toEqual(["-ngl", "0"])
    expect(isCode(resolve(m, 100 * MIB, dev, { mode: CUSTOM, cpuMoeLayers: 1 }), "placement_unsupported")).toBe(true)
    dev = { ...dev, freeVram: 300 * MIB }
    ok(resolve(m, 100 * MIB, dev, { mode: AUTO })) // still places some or zero layers
  })

  // Unified memory: no VRAM planning; experts on the CPU are refused; -ngl
  // and CPU-only are plain launch choices.
  test("unified placement", () => {
    const { model: m } = loadGptoss()
    const dev: Device = { platform: UNIFIED, cpuMoe: true, gpuLayers: true }
    let p = ok(resolve(m, 76873728, dev, { mode: AUTO }))
    expect(p.args).toEqual([])
    expect(p.note).not.toBe("")
    expect(p.gpuLayers).toBe(p.totalLayers)
    expect(isCode(resolve(m, 76873728, dev, { mode: CUSTOM, cpuMoeLayers: 2 }), "placement_unsupported")).toBe(true)
    p = ok(resolve(m, 76873728, dev, { mode: CUSTOM, gpuLayers: 10 }))
    expect(p.args).toEqual(["-ngl", "10"])
  })

  // Unsupported overrides fail with actionable messages.
  test("unsupported overrides", () => {
    const { model: m } = loadGptoss()
    const cases: ReadonlyArray<[Device, Request]> = [
      [
        { platform: DISCRETE, freeVram: 12 * GIB, hostAvailable: 64 * GIB, cpuMoe: false, gpuLayers: true },
        { mode: CUSTOM, cpuMoeLayers: 4 }
      ],
      [
        { platform: CPU_ONLY, hostAvailable: 64 * GIB, cpuMoe: true },
        { mode: CUSTOM, gpuLayers: 4 }
      ],
      [{ platform: CPU_ONLY, hostAvailable: 64 * GIB, cpuMoe: true }, { mode: GPU }],
      [
        { platform: CPU_ONLY, hostAvailable: 64 * GIB, cpuMoe: true },
        { mode: CUSTOM, cpuMoeLayers: 4 }
      ],
      [
        { platform: DISCRETE, freeVram: 12 * GIB, hostAvailable: 64 * GIB, cpuMoe: true, gpuLayers: true },
        { mode: CUSTOM, cpuMoeLayers: 99 }
      ],
      [
        { platform: DISCRETE, freeVram: 12 * GIB, hostAvailable: 64 * GIB, cpuMoe: true, gpuLayers: true },
        { mode: CUSTOM, gpuLayers: -1 }
      ],
      [
        { platform: DISCRETE, freeVram: 12 * GIB, hostAvailable: 64 * GIB, cpuMoe: true, gpuLayers: true, gpuCount: 2 },
        { mode: AUTO }
      ],
      [{ platform: DISCRETE, freeVram: 12 * GIB, hostAvailable: 64 * GIB }, { mode: "fastest" }]
    ]
    for (const [dev, req] of cases) {
      const r = resolve(m, 76873728, dev, req)
      expect(r instanceof PlacementError && r.code === "placement_unsupported" && r.message !== "").toBe(true)
    }
    // Host memory too small for the offload: does not fit, with the numbers.
    const dev: Device = { platform: DISCRETE, freeVram: 11899 * MIB, hostAvailable: GIB, cpuMoe: true, gpuLayers: true }
    expect(isCode(resolve(m, 1721303040, dev, { mode: AUTO }), "placement_does_not_fit")).toBe(true)
  })

  test("an unknown mode is quoted", () => {
    const r = resolve(denseModel(2, MIB), 0, { platform: CPU_ONLY }, { mode: "fastest" })
    expect(r instanceof PlacementError && r.message).toBe(
      'Unknown placement mode "fastest". Use auto, gpu, cpu or custom.'
    )
  })

  test("an unknown mode is quoted like Go's %q", () => {
    const message = (mode: string) => {
      const r = resolve(denseModel(2, MIB), 0, { platform: CPU_ONLY }, { mode })
      if (!(r instanceof PlacementError)) throw new Error("want a PlacementError")
      return r.message.slice("Unknown placement mode ".length, -". Use auto, gpu, cpu or custom.".length)
    }
    // Go: fmt.Sprintf("%q", ...) for each input.
    expect(message("a \x7f")).toBe(String.raw`"a \x7f"`)
    expect(message("\u00a0\u2028")).toBe(String.raw`"\u00a0\u2028"`)
    expect(message('q"\\\t\n\x07\x01')).toBe(String.raw`"q\"\\\t\n\a\x01"`)
    expect(message("é 😀 中")).toBe('"é 😀 中"')
    expect(message("\u{e0001}\ufeff")).toBe(String.raw`"\U000e0001\ufeff"`)
    expect(message("\ud800")).toBe('"\ufffd"')
  })

  // Go's strconv.Atoi with the error ignored: exact to int64, MaxInt64 past it.
  test("expert layers past 2^53 stay their own layers", () => {
    const t = (layer: string) => ({ name: `blk.${layer}.ffn_up_exps.weight`, dims: [MIB / 4], type: 0 })
    const ex = experts([
      t("0"),
      t("99999999999999999999"),
      t("9007199254740992"),
      t("9007199254740993"),
      t("9223372036854775807")
    ])
    expect(ex.tensors).toBe(5)
    expect([...ex.byLayer.keys()]).toEqual([0, 2n ** 63n - 1n, 9007199254740992n, 9007199254740993n])
    expect(ex.byLayer.get(0)).toBe(MIB)
    expect(ex.byLayer.get(2n ** 63n - 1n)).toBe(2 * MIB)
    expect(ex.names.get(0)).toEqual(["blk.0.ffn_up_exps.weight"])
    // Two expert layers: custom 2 is allowed, 3 is not, and layer 0 keeps only its own tensor.
    const m = {
      ...denseModel(2, 100 * MIB),
      tensors: [...denseModel(2, 100 * MIB).tensors, t("0"), t("99999999999999999999")]
    }
    const dev: Device = { platform: DISCRETE, freeVram: 8 * GIB, hostAvailable: 8 * GIB, cpuMoe: true, gpuLayers: true }
    const p = ok(resolve(m, MIB, dev, { mode: CUSTOM, cpuMoeLayers: 1 }))
    expect(p.hostExperts).toEqual(["blk.0.ffn_up_exps.weight"])
    expect(isCode(resolve(m, MIB, dev, { mode: CUSTOM, cpuMoeLayers: 3 }), "placement_unsupported")).toBe(true)
  })

  test("an empty mode is auto", () => {
    const p = ok(resolve(denseModel(2, MIB), 0, { platform: CPU_ONLY, hostAvailable: GIB }, { mode: "" }))
    expect(p.mode).toBe(AUTO)
    expect(p.note).toBe(describePlan(p, AUTO))
  })

  test("GB figures round like Go's FormatFloat", () => {
    expect(gib(0)).toBe("0.0 GB")
    expect(gib(512 * MIB)).toBe("0.5 GB")
    expect(gib(GIB / 4)).toBe("0.2 GB") // an exact tie rounds to even
    expect(gib((GIB * 3) / 4)).toBe("0.8 GB")
    expect(gib(15 * GIB)).toBe("15.0 GB")
  })

  test("the JSON form has Go's keys in Go's order", () => {
    const p = ok(resolve(denseModel(2, MIB), 0, { platform: CPU_ONLY, hostAvailable: GIB }, { mode: AUTO }))
    expect(Object.keys(planJSON(p))).toEqual([
      "mode",
      "platform",
      "pool",
      "gpuLayers",
      "totalLayers",
      "cpuMoeLayers",
      "hostTensors",
      "hostLayers",
      "gpuBytes",
      "hostBytes",
      "kvBytes",
      "workspaceBytes",
      "reserveBytes",
      "freeVramBytes",
      "note"
    ])
  })
})

describe("loadModel", () => {
  const dir = mkdtempSync(join(tmpdir(), "lb-placement-"))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  test("reads the tensor table and the file size of a synthetic MoE header", async () => {
    const path = join(dir, "moe.gguf")
    writeMoEGGUF(path, 3 * GIB)
    const m = await Effect.runPromise(loadModel(path, 2))
    expect(m.artifactBytes).toBe(3 * GIB)
    expect(m.layers).toBe(2)
    expect(m.tensors.map((t) => t.name)).toEqual([
      "blk.0.ffn_down_exps.weight",
      "blk.1.ffn_down_exps.weight",
      "blk.0.attn_q.weight",
      "blk.1.attn_q.weight",
      "output.weight"
    ])
    expect(experts(m.tensors).byLayer.get(0)).toBe(GIB)
  })
})
