// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/memory: gpulimit_test.go, gpupool_test.go, nvidia_test.go and the parsers of
 * controller_test.go (TestParseVMStatAndFootprint), plus the lab host.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AdmissionError } from "../../src/memory/admission.ts"
import { Controller } from "../../src/memory/controller.ts"
import { GIB, MIB } from "../../src/memory/estimate.ts"
import { GPUPool } from "../../src/memory/gpupool.ts"
import {
  appleWorkingSetHeuristic,
  darwinHost,
  type DarwinHost,
  goParseFloat,
  type HostProvider,
  labHost,
  makeHostProvider,
  linuxHost,
  meminfo,
  parseFootprint,
  parseListDevices,
  parseVMStat,
  probeGpuWorkingSet
} from "../../src/memory/host.ts"
import { detectSpecs, type GPUMemory, parseGPUMemory, parseNvidiaSMI } from "../../src/memory/specs.ts"
import { controllerOf, failure, RESERVE, run, unsampled } from "./memorytest.ts"

const tempDir = () => fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-memory-")))

test("vm_stat and footprint (TestParseVMStatAndFootprint)", () => {
  const vm =
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                                   100.\nPages active:      5.\nPages inactive:                              50.\nPages speculative:                           25.\n"
  expect(parseVMStat(vm)).toBe(175 * 16384)
  expect(parseVMStat("Pages free: 1.\n")).toBeUndefined()
  expect(parseVMStat("(page size of 4096 bytes)\nPages free: 1.\n")).toBeUndefined()
  const fp =
    "  Dirty      Clean  Reclaimable    Regions    Category\n2160 KB     544 KB          0 B        409    TOTAL\n"
  expect(parseFootprint(fp)).toBe((2160 + 544) * 1024)
  expect(parseFootprint("1.5 GB 0.5 MB TOTAL")).toBe(1.5 * GIB + 0.5 * MIB)
  expect(parseFootprint("12 KB TOTAL")).toBeUndefined()
  expect(parseFootprint("nothing here")).toBeUndefined()
})

test("/proc/meminfo", () => {
  const text = "MemTotal:       65536000 kB\nMemFree:  1 kB\nMemAvailable:   32768000 kB\n"
  expect(meminfo("MemTotal", text)).toBe(65536000 * 1024)
  expect(meminfo("MemAvailable", text)).toBe(32768000 * 1024)
  expect(meminfo("Missing", text)).toBe(-1)
  expect(linuxHost(5).topology()).toEqual({ unified: false, systemCapacity: 5, gpuWorkingSetBytes: 0 })
})

test("nvidia-smi (TestParseNvidiaSMI, TestParseGPUMemory)", () => {
  expect(parseNvidiaSMI("NVIDIA GeForce RTX 3060, 12288\nNVIDIA A10, 23028\n\n")).toEqual([
    { name: "NVIDIA GeForce RTX 3060", memoryMiB: 12288 },
    { name: "NVIDIA A10", memoryMiB: 23028 }
  ])
  expect(parseNvidiaSMI("")).toEqual([])
  expect(parseNvidiaSMI("No devices were found")).toEqual([])
  expect(parseGPUMemory("0, NVIDIA GeForce RTX 3060, 11899, 12288\n1, NVIDIA A10, 22000, 23028\nbad line\n")).toEqual([
    { index: 0, name: "NVIDIA GeForce RTX 3060", freeBytes: 11899 * MIB, totalBytes: 12288 * MIB },
    { index: 1, name: "NVIDIA A10", freeBytes: 22000 * MIB, totalBytes: 23028 * MIB }
  ])
})

describe("Metal's working-set limit", () => {
  test("llama-server --list-devices (TestParseListDevices)", () => {
    const real =
      "Available devices:\n  MTL0: Apple M4 Max (53084 MiB, 53083 MiB free)\n  BLAS: Accelerate (0 MiB, 0 MiB free)\n"
    expect(parseListDevices(real)).toBe(53084 * MIB)
    for (const out of [
      "Available devices:\n",
      "Available devices:\n  BLAS: Accelerate (0 MiB, 0 MiB free)\n",
      "Available devices:\n  CUDA0: NVIDIA (24000 MiB, 23000 MiB free)\n",
      "  MTL0: Apple (0 MiB, 0 MiB free)\n",
      "  MTL0: Apple (99999999999999999999 MiB, 0 MiB free)\n",
      "error: MTL0 is unavailable\n",
      ""
    ]) {
      expect(parseListDevices(out)).toBeUndefined()
    }
  })

  /** A llama-server that only knows --list-devices. */
  const fakeServer = (script: string): string => {
    const p = join(tempDir(), "llama-server")
    fs.writeFileSync(p, "#!/bin/sh\n" + script + "\n", { mode: 0o700 })
    return p
  }
  const macProvider = (pinned: boolean) =>
    run(
      darwinHost(
        { unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: appleWorkingSetHeuristic(64 * GIB) },
        pinned
      )
    )
  const METAL_LINE = `echo "  MTL0: Apple M4 Max (53084 MiB, 53083 MiB free)"`

  test("the probe replaces the heuristic, once (TestProbeGPUWorkingSet)", async () => {
    const d = await macProvider(false)
    expect(d.topology().gpuWorkingSetBytes).toBe(48 * GIB)
    const marker = join(tempDir(), "ran")
    const bin = fakeServer(`[ "$1" = "--list-devices" ] || exit 9\necho x >> "${marker}"\n${METAL_LINE}`)
    expect(await run(probeGpuWorkingSet(d, bin))).toBe(53084 * MIB)
    expect(d.topology().gpuWorkingSetBytes).toBe(53084 * MIB)
    // Read once: a second call spawns nothing.
    await run(probeGpuWorkingSet(d, bin))
    expect(fs.readFileSync(marker, "utf8")).toBe("x\n")
  })

  test("on any failure the current limit stands (TestProbeGPUWorkingSetFallbacks)", async () => {
    for (const script of [
      "exit 1",
      `echo "  BLAS: Accelerate (0 MiB, 0 MiB free)"`,
      `echo "  MTL0: Apple (999999 MiB, 0 MiB free)"`,
      "echo nonsense"
    ]) {
      const d = await macProvider(false)
      expect(await run(probeGpuWorkingSet(d, fakeServer(script)))).toBeUndefined()
      expect(d.topology().gpuWorkingSetBytes).toBe(48 * GIB)
    }
    const d = await macProvider(false)
    expect(await run(probeGpuWorkingSet(d, join(tempDir(), "missing")))).toBeUndefined()
    // A hung binary cannot hold startup: a timeout ends it.
    const start = Date.now()
    const hung = await run(probeGpuWorkingSet(d, fakeServer("exec sleep 30")).pipe(Effect.timeoutOption("100 millis")))
    expect(hung._tag).toBe("None")
    expect(Date.now() - start).toBeLessThan(5000)
    // A failed probe can succeed later, once a runtime is installed.
    expect(await run(probeGpuWorkingSet(d, fakeServer(METAL_LINE)))).toBe(53084 * MIB)
    // The environment override wins.
    const pinned: DarwinHost = await run(
      darwinHost({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 20 * GIB }, true)
    )
    expect(await run(probeGpuWorkingSet(pinned, fakeServer(METAL_LINE)))).toBeUndefined()
    expect(pinned.topology().gpuWorkingSetBytes).toBe(20 * GIB)
    // Not a Mac: nothing happens.
    const other: HostProvider = linuxHost(64 * GIB)
    expect(await run(probeGpuWorkingSet(other, fakeServer(METAL_LINE)))).toBeUndefined()
  })

  test("the real limit reaches admission (TestGPULimitReachesAdmission)", async () => {
    const d = await macProvider(false)
    const host: HostProvider = {
      topology: () => d.topology(),
      snapshot: Effect.succeed({ available: 62 * GIB, pressure: "normal" })
    }
    const c = controllerOf(unsampled(host))
    const model = { unifiedBytes: 50 * GIB, hostBytes: 0, acceleratorBytes: 50 * GIB, confidence: "derived" }
    const before = await failure(c.checkAdmission(model))
    expect(before instanceof AdmissionError && [before.permanent, before.poolId]).toEqual([true, "gpu-working-set"])
    expect(await run(probeGpuWorkingSet(d, fakeServer(METAL_LINE)))).toBe(53084 * MIB)
    const after = await failure(c.checkAdmission(model))
    expect(after instanceof AdmissionError && after.permanent).toBe(false)
  })

  test("asking about devices keeps the gateway's credentials back (TestProbingDevicesKeepsCredentialsBack)", async () => {
    const dir = tempDir()
    const bin = join(dir, "dump")
    const out = join(dir, "env.txt")
    fs.writeFileSync(bin, '#!/bin/sh\n/usr/bin/env > "$ENV_DUMP"\n', { mode: 0o700 })
    const saved = { dump: process.env["ENV_DUMP"], token: process.env["HF_TOKEN"] }
    process.env["ENV_DUMP"] = out
    process.env["HF_TOKEN"] = "planted-token"
    try {
      const d = await run(darwinHost({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 0 }, false))
      await run(probeGpuWorkingSet(d, bin))
    } finally {
      if (saved.dump === undefined) delete process.env["ENV_DUMP"]
      else process.env["ENV_DUMP"] = saved.dump
      if (saved.token === undefined) delete process.env["HF_TOKEN"]
      else process.env["HF_TOKEN"] = saved.token
    }
    const env = fs.readFileSync(out, "utf8")
    expect(env).not.toContain("planted-")
    expect(env).toContain("ENV_DUMP=")
  })
})

test("the gpu:0 pool (TestGPUPool)", async () => {
  let free = 10 * GIB
  const p = new GPUPool({
    reserve: 512 * MIB,
    sample: () =>
      Effect.sync((): ReadonlyArray<GPUMemory> => [{ index: 0, name: "", freeBytes: free, totalBytes: 12 * GIB }]),
    nvidiaPresent: () => true
  })
  const a = await run(p.admit("llm", 6 * GIB))
  // A second load while the first is still starting counts its pending bytes.
  const pending = await failure(p.admit("image", 4 * GIB))
  expect(pending instanceof AdmissionError && [pending.poolId, pending.permanent, pending.reason]).toEqual([
    "gpu:0",
    false,
    "gpu-memory"
  ])
  // Once resident, the sample shows its memory: only the sample counts.
  free = 4 * GIB
  a.resident()
  expect(await failure(p.admit("image", 3 * GIB))).toBeUndefined()
  a.release()
  // Bigger than the card: permanent.
  const big = await failure(p.admit("llm", 13 * GIB))
  expect(big instanceof AdmissionError && big.permanent).toBe(true)
  // No GPU visible: refused with a reason.
  p.sample = () => Effect.succeed([])
  const none = await failure(p.admit("llm", GIB))
  expect(none instanceof AdmissionError && none.reason).toBe("measurement-unavailable")
})

test("the lab host reads its file on every sample", async () => {
  const path = join(tempDir(), "host.json")
  const write = (availableBytes: number, pressure: string) =>
    fs.writeFileSync(
      path,
      JSON.stringify({ capacityBytes: 64 * GIB, unified: true, gpuWorkingSetBytes: 48 * GIB, availableBytes, pressure })
    )
  write(30 * GIB, "normal")
  const h = await run(labHost(path))
  expect(h.topology()).toEqual({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 48 * GIB })
  expect(await run(h.snapshot)).toEqual({ available: 30 * GIB, pressure: "normal" })
  write(2 * GIB, "critical")
  expect(await run(h.snapshot)).toEqual({ available: 2 * GIB, pressure: "critical" })
  fs.rmSync(path)
  expect(await run(h.snapshot)).toEqual({ available: -1, pressure: "unknown" })
  expect(await failure(labHost(path))).toBeDefined()
  const c = await run(Controller.make(h, RESERVE, false))
  expect(c.topology().unified).toBe(true)
})

test("the lab host file is read as json.Unmarshal reads it", async () => {
  const path = join(tempDir(), "host.json")
  const h = await run(labHost((fs.writeFileSync(path, "{}"), path)))
  const sample = (text: string) => (fs.writeFileSync(path, text), run(h.snapshot))
  // Keys match case-insensitively; null and unknown keys leave the zero value.
  expect(await sample('{"AvailableBytes":5,"PRESSURE":"normal","other":[1]}')).toEqual({
    available: 5,
    pressure: "normal"
  })
  expect(await sample('{"availableBytes":null}')).toEqual({ available: 0, pressure: "" })
  expect(await sample("null")).toEqual({ available: 0, pressure: "" })
  // A value of the wrong type, or not an object at all, is an unreadable file.
  for (const text of [
    '{"availableBytes":1.5e10,"pressure":"normal"}',
    '{"availableBytes":"5","pressure":"normal"}',
    '{"availableBytes":5,"pressure":1}',
    '{"availableBytes":5,"unified":"yes"}',
    "[]",
    "5",
    "{"
  ])
    expect([text, await sample(text)]).toEqual([text, { available: -1, pressure: "unknown" }])
  fs.writeFileSync(path, '{"capacityBytes":"64"}')
  expect(await failure(labHost(path))).toBeDefined()
})

test("LOCALBASE_GPU_WORKING_SET_GB is read as strconv.ParseFloat reads it", () => {
  // Each expectation is what Go's strconv.ParseFloat(s, 64) returned; undefined is an error.
  const cases: ReadonlyArray<readonly [string, number | undefined]> = [
    ["1", 1],
    ["1.5", 1.5],
    ["1e400", undefined],
    ["-1e400", undefined],
    ["1e-400", 0],
    ["0x1p4", 16],
    ["0X1P-2", 0.25],
    ["0x1.8p1", 3],
    ["0x.8p1", 1],
    ["0x1p", undefined],
    ["0xp1", undefined],
    ["0x1", undefined],
    ["0x", undefined],
    ["0x1_0p4", 256],
    ["0x_1p4", 16],
    ["0x1__0p4", undefined],
    ["0x1p1_0", 1024],
    ["1_000", 1000],
    ["1__0", undefined],
    ["_1", undefined],
    ["1_", undefined],
    ["1e5_0", 1e50],
    ["1._5", undefined],
    ["inf", Infinity],
    ["+Inf", Infinity],
    ["-infinity", -Infinity],
    ["Infinity", Infinity],
    ["infin", undefined],
    ["+nan", undefined],
    [".5", 0.5],
    ["5.", 5],
    [".", undefined],
    ["+", undefined],
    ["1e", undefined],
    ["1e+", undefined],
    ["abc", undefined],
    ["0x1fffffffffffffp971", 1.7976931348623157e308],
    ["0x1fffffffffffff8p967", undefined],
    ["0x1p1024", undefined],
    ["0x1p-1074", 5e-324],
    ["0x1p-1075", 0],
    ["0x3p-1076", 5e-324],
    ["0x123456789abcdef0123456789p-20", 8.596805828370696e22],
    ["123456789012345678901234567890", 1.2345678901234568e29],
    ["1.7976931348623159e308", undefined],
    ["0x1p99999999", undefined],
    ["0x0p99999", 0]
  ]
  for (const [s, want] of cases) expect([s, goParseFloat(s)]).toEqual([s, want])
  expect(goParseFloat("NaN")).toBeNaN()
})

test("this computer: its provider reads memory, and its summary names it", async () => {
  const h = await run(makeHostProvider())
  const topo = h.topology()
  expect(topo.systemCapacity).toBeGreaterThan(0)
  expect(topo.unified).toBe(process.platform === "darwin")
  const snap = await run(h.snapshot)
  expect(snap.pressure).toBe("normal")
  expect(snap.available).toBeGreaterThan(0)
  const s = await run(detectSpecs())
  expect(s.ramGb).toBe(Math.round(topo.systemCapacity / GIB))
  if (process.platform === "darwin") expect([s.osName, s.isMac]).toEqual(["macOS", true])
})
