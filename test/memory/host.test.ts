// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { GIB, MIB } from "../../src/memory/estimate.ts"
import { GPUPool } from "../../src/memory/gpupool.ts"
import {
  appleWorkingSetHeuristic,
  darwinHost,
  labHost,
  linuxHost,
  makeHostProvider,
  meminfo,
  parseFootprint,
  parseListDevices,
  darwinSnapshot,
  parseVMStat,
  probeGpuWorkingSet
} from "../../src/memory/host.ts"
import { detectSpecs, parseGPUMemory, parseNvidiaSMI } from "../../src/memory/specs.ts"
import { failureOf, run, setEnv } from "../effects.ts"
import { nvidiaGpu } from "./gpus.ts"
import { tempDir } from "../tempDirs.ts"
import { controllerOf } from "./memorytest.ts"

const PAGES = "Pages free: 100.\nPages active: 5.\nPages inactive: 50.\nPages speculative: 25.\n"
const PROC = "MemTotal:       65536000 kB\nMemFree:  1 kB\nMemAvailable:   32768000 kB\n"
const metal = (sizes: string) =>
  `Available devices:\n  MTL0: Apple M4 Max (${sizes})\n  BLAS: Accelerate (0 MiB, 0 MiB free)\n`

test.each<[string, unknown, unknown]>([
  ["vm_stat", parseVMStat(`(page size of 16384 bytes)\n${PAGES}`), 175 * 16384],
  ["vm_stat without a page size", parseVMStat(PAGES), undefined],
  ["vm_stat without every count", parseVMStat("(page size of 4096 bytes)\nPages free: 1.\n"), undefined],
  [
    "a Mac under pressure",
    darwinSnapshot(`(page size of 16384 bytes)\n${PAGES}`, 2),
    { available: 175 * 16384, pressure: "constrained" }
  ],
  [
    "a Mac whose pressure can't be read",
    darwinSnapshot(`(page size of 16384 bytes)\n${PAGES}`, 0),
    { available: 175 * 16384, pressure: "unknown" }
  ],
  ["footprint", parseFootprint("Dirty Clean\n2160 KB  544 KB  0 B  409  TOTAL\n", true), (2160 + 544) * 1024],
  ["footprint, dirty alone", parseFootprint("Dirty Clean\n2160 KB  544 KB  0 B  409  TOTAL\n", false), 2160 * 1024],
  ["footprint in larger units", parseFootprint("1.5 GB 0.5 MB TOTAL", true), 1.5 * GIB + 0.5 * MIB],
  ["footprint with one figure", parseFootprint("12 KB TOTAL", true), undefined],
  ["footprint with none", parseFootprint("nothing here", true), undefined],
  ["/proc/meminfo", meminfo("MemAvailable", PROC), 32768000 * 1024],
  ["/proc/meminfo without the row", meminfo("Missing", PROC), -1],
  [
    "nvidia-smi",
    parseNvidiaSMI("NVIDIA GeForce RTX 3060, 12288\nNVIDIA A10, 23028\n\n"),
    [
      { name: "NVIDIA GeForce RTX 3060", memoryMiB: 12288 },
      { name: "NVIDIA A10", memoryMiB: 23028 }
    ]
  ],
  ["nvidia-smi without a GPU", parseNvidiaSMI("No devices were found"), []],
  [
    "nvidia-smi's free memory",
    parseGPUMemory("1, NVIDIA GeForce RTX 3060, GPU-1a2b, 00000000:0A:00.0, 11899, 12288\nbad line\n"),
    [nvidiaGpu(1, { uuid: "GPU-1a2b", pci: "0000:0a:00.0" })]
  ],
  ["llama-server's devices", parseListDevices(metal("53084 MiB, 53083 MiB free")), 53084 * MIB],
  ["llama-server's devices without a size", parseListDevices(metal("0 MiB, 0 MiB free")), undefined],
  [
    "llama-server's devices past any number",
    parseListDevices(metal("99999999999999999999 MiB, 0 MiB free")),
    undefined
  ],
  [
    "llama-server's devices without Metal",
    parseListDevices("  CUDA0: NVIDIA (24000 MiB, 23000 MiB free)\n"),
    undefined
  ],
  ["llama-server's error about a device", parseListDevices("error: MTL0 is unavailable\n"), undefined]
])("the output of %s", (_, parsed, want) => {
  expect(parsed).toEqual(want)
})

describe("Metal's working-set limit", () => {
  const LIMIT = 53084 * MIB
  const SAYS_LIMIT = `echo "  MTL0: Apple M4 Max (53084 MiB, 53083 MiB free)"`

  const llamaServer = (script: string) => {
    const path = join(tempDir(), "llama-server")
    fs.writeFileSync(path, `#!/bin/sh\n${script}\n`, { mode: 0o700 })
    return path
  }
  const mac = ({ gpuWorkingSetBytes = appleWorkingSetHeuristic(64 * GIB), pinned = false } = {}) =>
    run(darwinHost({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes }, pinned))

  test("is asked of llama-server once, and reaches admission", async () => {
    const host = await mac()
    const c = controllerOf({
      topology: () => host.topology(),
      snapshot: Effect.succeed({ available: 62 * GIB, pressure: "normal" })
    })
    const model = { unifiedBytes: 50 * GIB, hostBytes: 0, acceleratorBytes: 50 * GIB, confidence: "derived" }
    expect(await failureOf(c.checkAdmission(model))).toMatchObject({ permanent: true, poolId: "gpu-working-set" })
    const asked = join(tempDir(), "asked")
    const server = llamaServer(`[ "$1" = "--list-devices" ] || exit 9\necho x >> "${asked}"\n${SAYS_LIMIT}`)
    expect(await run(probeGpuWorkingSet(host, server))).toBe(LIMIT)
    await run(probeGpuWorkingSet(host, server))
    expect(fs.readFileSync(asked, "utf8")).toBe("x\n")
    expect(host.topology().gpuWorkingSetBytes).toBe(LIMIT)
    expect(await failureOf(c.checkAdmission(model))).toBeUndefined()
  })

  test.each([
    ["fails", "exit 1"],
    ["has no Metal device", `echo "  BLAS: Accelerate (0 MiB, 0 MiB free)"`],
    ["says more than the computer has", `echo "  MTL0: Apple (999999 MiB, 0 MiB free)"`],
    ["hangs", "exec sleep 30"],
    ["hangs and won't be told to stop", "trap '' TERM\nwhile :; do sleep 0.1; done"]
  ])("stands when llama-server %s, and can be asked again", async (_, script) => {
    const host = await mac()
    const answer = await run(probeGpuWorkingSet(host, llamaServer(script)).pipe(Effect.timeoutOption("1 second")))
    expect(answer).not.toMatchObject({ value: expect.any(Number) })
    expect(host.topology().gpuWorkingSetBytes).toBe(48 * GIB)
    expect(await run(probeGpuWorkingSet(host, llamaServer(SAYS_LIMIT)))).toBe(LIMIT)
  })

  test("set by the owner wins, and elsewhere than on a Mac nothing is asked", async () => {
    const pinned = await mac({ gpuWorkingSetBytes: 20 * GIB, pinned: true })
    expect(await run(probeGpuWorkingSet(pinned, llamaServer(SAYS_LIMIT)))).toBeUndefined()
    expect(pinned.topology().gpuWorkingSetBytes).toBe(20 * GIB)
    expect(await run(probeGpuWorkingSet(linuxHost(64 * GIB), llamaServer(SAYS_LIMIT)))).toBeUndefined()
  })

  test("is asked without the gateway's credentials", async () => {
    const dump = join(tempDir(), "env.txt")
    setEnv({ HF_TOKEN: "planted-token" })
    await run(probeGpuWorkingSet(await mac(), llamaServer(`/usr/bin/env > "${dump}"`)))
    expect(fs.readFileSync(dump, "utf8")).toContain("PATH=")
    expect(fs.readFileSync(dump, "utf8")).not.toContain("planted-")
  })
})

test("the first GPU's memory: starting loads count, resident ones are in its sample", async () => {
  const gpus = [{ ...nvidiaGpu(0), freeBytes: 10 * GIB }]
  const sample = () => Effect.sync(() => [...gpus])
  const pool = new GPUPool({ reserve: 512 * MIB, sample, nvidiaPresent: () => true })
  const refusal = (gib: number) => failureOf(pool.admit("image", gib * GIB))
  const starting = await run(pool.admit("llm", 6 * GIB))
  expect(await refusal(4)).toMatchObject({ poolId: "gpu:0", permanent: false, reason: "gpu-memory" })
  gpus[0]!.freeBytes = 4 * GIB
  starting.resident()
  expect(await refusal(3)).toBeUndefined()
  expect(await refusal(13)).toMatchObject({ permanent: true })
  gpus.length = 0
  expect(await refusal(1)).toMatchObject({ reason: "measurement-unavailable" })
  const bypassed = new GPUPool({ reserve: 512 * MIB, bypass: true, sample, nvidiaPresent: () => true })
  expect(await failureOf(bypassed.admit("image", 13 * GIB))).toBeUndefined()
})

test("the lab host reads its file on every sample, and a file it cannot read measures nothing", async () => {
  const path = join(tempDir(), "host.json")
  const write = (text: string) => fs.writeFileSync(path, text)
  write(JSON.stringify({ capacityBytes: 64 * GIB, unified: true, gpuWorkingSetBytes: 48 * GIB }))
  const host = await run(labHost(path))
  expect(host.topology()).toEqual({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 48 * GIB })
  const unmeasured = { available: -1, pressure: "unknown" } as const
  for (const [text, want] of [
    ['{"availableBytes":5,"pressure":"critical","other":[1]}', { available: 5, pressure: "critical" }],
    ['{"availableBytes":null}', { available: 0, pressure: "" }],
    ['{"availableBytes":1.5,"pressure":"normal"}', unmeasured],
    ['{"availableBytes":"5","pressure":"normal"}', unmeasured],
    ['{"availableBytes":5,"unified":"yes"}', unmeasured],
    ["null", unmeasured],
    ["{", unmeasured]
  ] as const) {
    write(text)
    expect([text, await run(host.snapshot)]).toEqual([text, want])
  }
  write('{"capacityBytes":"64"}')
  expect(await failureOf(labHost(path))).toBeDefined()
  fs.rmSync(path)
  expect(await run(host.snapshot)).toEqual(unmeasured)
  expect(await failureOf(labHost(path))).toBeDefined()
})

test("this computer: its provider reads memory, and its summary names it", async () => {
  setEnv({ LOCALBASE_LAB_HOST_FILE: undefined })
  const host = await run(makeHostProvider)
  const { systemCapacity, unified } = host.topology()
  expect(unified).toBe(process.platform === "darwin")
  const { available, pressure } = await run(host.snapshot)
  expect(pressure).toBe("normal")
  expect(available).toBeGreaterThan(0)
  const summary = await run(detectSpecs())
  expect(summary.ramGb).toBe(Math.round(systemCapacity / GIB))
  expect(summary.isMac).toBe(process.platform === "darwin")
})
