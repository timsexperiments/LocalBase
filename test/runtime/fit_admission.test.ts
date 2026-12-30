// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// What the pages and commands say of a model, against what its load would meet on that computer.
import { expect, test } from "bun:test"
import { Effect, Logger, Result } from "effect"
import { existsSync, truncateSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { loadSync } from "../../src/backends/definition.ts"
import { INSTALLED, newHost } from "../../src/backends/host.ts"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { catalogGeometry } from "../../src/catalog/geometry.ts"
import { isDecision, primary, type Spec } from "../../src/catalog/spec.ts"
import { LOAD_DEFAULTS } from "../../src/conf/conf.ts"
import type { Geometry } from "../../src/gguf/gguf.ts"
import { pickedBackend, thisDevice } from "../../src/library/deviceBackends.ts"
import { machineWith } from "../../src/library/thisMachine.ts"
import { type Demand, GIB, launchShape } from "../../src/memory/estimate.ts"
import { loadable, type Machine } from "../../src/memory/machine.ts"
import { fromSpec } from "../../src/models/fromSpec.ts"
import { AUTO, CPU_ONLY, type Device, DISCRETE, RESERVE_BYTES, UNIFIED } from "../../src/placement/placement.ts"
import type { PlacementError } from "../../src/placement/placement.ts"
import { Root } from "../../src/root/root.ts"
import { fitFor } from "../../src/runtime/fit.ts"
import { applyPlacement } from "../../src/runtime/llmPlacement.ts"
import { LlmPlanner } from "../../src/runtime/llmPlan.ts"
import { chooseLoad } from "../../src/runtime/loadSize.ts"
import { mediaShape } from "../../src/runtime/plan.ts"
import { serviceDemand } from "../../src/runtime/serviceDemand.ts"
import type { Target } from "../../src/runtime/target.ts"
import { emptyConfig } from "../../src/store/config.ts"
import type { Store } from "../../src/store/handle.ts"
import type { ObservedPeak } from "../../src/store/records.ts"
import { failureOf, run } from "../effects.ts"
import { newGGUF } from "../gguf/builder.ts"
import { controllerOf, FakeHost, mac, pc } from "../memory/memorytest.ts"
import { UNKNOWN_FAMILY } from "../../src/catalog/spec.ts"
import { PICTURES, safetensorsHeader } from "../models/pictures.ts"
import { tempDir } from "../tempDirs.ts"

const catalog = builtInCatalog()
const backends = loadSync(tempDir())
/** What macOS and its apps are taken to hold. */
const IN_USE = 3 * GIB

const withPeaks = (peaks: ReadonlyArray<ObservedPeak>) =>
  ({ observedPeaks: () => Effect.succeed(peaks) }) as unknown as Store

const targetOf = (s: Spec, backendId: string, imported = false): Target => {
  const model = fromSpec(s)
  const backend = backends.get(backendId)!
  return { modelId: s.modelId, model, variant: model.variants[0], backend, dir: tempDir(), manual: false, imported }
}

interface Computer {
  readonly m: Machine
  readonly gpuBytes: number
  /** What would run a model, by the same choice the gateway makes. */
  readonly runs: Machine["backendOf"]
}

const dir = tempDir()
const device = await run(thisDevice(new Root(dir)))

/** A Mac as the commands see it. The backends are those of the computer that runs the test. */
const macOf = async (gib: number): Promise<Computer> => {
  const { capacityBytes, gpuLimitBytes } = mac(gib)
  const host = Object.assign(
    new FakeHost({ unified: true, systemCapacity: capacityBytes, gpuWorkingSetBytes: gpuLimitBytes }, capacityBytes),
    { reportsPressure: true }
  )
  const m = await run(machineWith(host, new Root(dir), LOAD_DEFAULTS, undefined))
  return { m, gpuBytes: 0, runs: pickedBackend(device.registry, device.host) }
}

/** A Linux computer, with a separate GPU of this size or none. */
const pcOf = (gib: number, gpuGib = 0): Computer => {
  const accelerators = gpuGib > 0 ? ["cpu", "cuda", "vulkan"] : ["cpu"]
  const picked = pickedBackend(
    backends,
    newHost(accelerators, backends, () => INSTALLED, undefined, { os: "linux", arch: "x64" })
  )
  const runs: Machine["backendOf"] = (s) => {
    const on = picked(s)
    // On a Mac, admission counts a backend for the CPU as any other.
    return on && { ...on, cpuOnly: on.cpuOnly && process.platform !== "darwin" }
  }
  return { m: { ...pc(gib, gpuGib), backendOf: runs }, gpuBytes: gpuGib * GIB, runs }
}

/** A load as a request sizes it, or why placement has no room for it on this device. */
type Load = (device: Device) => Effect.Effect<{ readonly demand: Demand }, PlacementError>
interface Loads {
  readonly demands: ReadonlyArray<Demand>
  readonly each: ReadonlyArray<Load>
}

/** A file of this size whose header has the model's layers, as placement reads them. */
const writeLayers = (path: string, size: number, { blockCount }: Geometry) => {
  if (existsSync(path)) return
  const g = newGGUF(blockCount, 0)
  const each = Math.floor((size * 0.9) / blockCount / 4)
  for (let layer = 0; layer < blockCount; layer++) g.tensor(`blk.${layer}.attn_q.weight`, [each])
  writeFileSync(path, g.bytes())
  truncateSync(path, size)
}

const models = tempDir()

/** The loads a request would try, by the planner, placement and demand that the gateway uses. */
const realLoads = (
  s: Spec,
  { m, runs }: Computer,
  peaks: ReadonlyArray<ObservedPeak>,
  target?: Target
): Effect.Effect<Loads, unknown> => {
  const store = withPeaks(peaks)
  if (s.kind !== "llm") {
    return Effect.map(serviceDemand(catalog, store, target ?? targetOf(s, runs(s)!.backendId)), (demand) => ({
      demands: [demand],
      each: [() => Effect.succeed({ demand })]
    }))
  }
  const geometry = catalogGeometry(s)
  const file = primary(s)!
  if (geometry !== undefined) {
    writeLayers(join(target?.dir ?? models, file.filename), file.expectedSizeBytes, geometry)
  }
  const deps = { catalog, store, modelsDir: models, memoryGB: m.totalGb }
  const planner = new LlmPlanner(
    { ...deps, ctxOverride: 0, modelFileOverride: "", portOverride: 0 },
    {
      config: () => ({ ...emptyConfig(), ...m.chat }),
      device: () => Effect.succeed({ platform: platformOf(m) })
    }
  )
  // What the installed file's header would say.
  planner["geometryFor"] = () => geometry
  return Effect.gen(function* () {
    const full = yield* planner.plan(s.modelId, target)
    const plans = [full]
    for (const reduction of planner.reductions(full, target)) {
      plans.push(yield* planner.plan(s.modelId, target, reduction))
    }
    const demands = yield* Effect.forEach(plans, (plan) => planner.demandFor(s.modelId, plan, target))
    const each = plans.map((plan, i): Load => (device) => {
      const placing = {
        ...{ modelId: s.modelId, plan, request: { mode: AUTO }, device: Effect.succeed(device) },
        ...{ spec: planner.specFor(s.modelId, target), admittedBytes: Effect.succeed(0) }
      }
      return applyPlacement(placing).pipe(Effect.as({ demand: demands[i]! }), Effect.provide(Logger.layer([])))
    })
    return { demands, each }
  })
}

const platformOf = (m: Machine) => (m.unified ? UNIFIED : m.ownGpuBytes > 0 ? DISCRETE : CPU_ONLY)

/** How a request meets a computer with this much free: at its usual size, smaller or into the reserve, or refused. */
const loadsWith = async ({ m, gpuBytes }: Computer, { demands, each }: Loads, free: number) => {
  const topology = { unified: m.unified, systemCapacity: m.capacityBytes, gpuWorkingSetBytes: m.gpuLimitBytes }
  const memory = controllerOf(Object.assign(new FakeHost(topology, free), { reportsPressure: m.unified }))
  const device: Device = {
    ...{ platform: platformOf(m), gpuLayers: true, cpuMoe: true, freeVram: gpuBytes },
    hostAvailable: await run(memory.headroom(["llm"]))
  }
  const [usual, ...smaller] = each.map((load) => load(device))
  const chosen = await run(Effect.result(chooseLoad({ memory }, "llm", [usual!, ...smaller])))
  if (Result.isFailure(chosen)) return "refused"
  const { demand } = chosen.success
  if ((await failureOf(memory.checkAdmission(demand, ["llm"]))) !== undefined) return "refused"
  return demand === demands[0] ? "usual" : "smaller"
}

const computers: Array<[string, Computer]> = [
  ...(await Promise.all(
    [8, 16, 24, 32, 64].map(async (gib): Promise<[string, Computer]> => [`a Mac of ${gib} GiB`, await macOf(gib)])
  )),
  ...[8, 9, 12, 16, 18, 32, 64].map((gib): [string, Computer] => [`${gib} GiB without a GPU`, pcOf(gib)]),
  ...[
    [16, 8],
    [16, 24],
    [32, 12],
    [64, 24]
  ].map(([gib, gpu]): [string, Computer] => [`${gib} GiB beside a GPU of ${gpu}`, pcOf(gib!, gpu)])
]

const peak = (launch: string, peakBytes: number): ObservedPeak => ({
  ...{ modelId: "", artifactSha256: "", method: "footprint", launchShape: launch, peakBytes }
})

/** Peaks that count for this model on this computer, one of them for only its usual load, and one that counts nowhere. */
const seen = (s: Spec, c: Computer, { demands }: Loads) => {
  const more = Math.round(Math.max(...demands.map((d) => d.unifiedBytes)) * 1.3)
  const shapes =
    s.kind === "llm"
      ? [LOAD_DEFAULTS.ctxSize, 16384].map((ctxTokens) =>
          launchShape({
            ctxTokens,
            slots: 1,
            cacheTypeK: "q8_0",
            cacheTypeV: "q8_0",
            promptCacheBytes: 0,
            decision: false
          })
        )
      : [mediaShape(c.runs(s)!.backendId)]
  return [...shapes.map((shape) => peak(shape, more)), peak(mediaShape("another"), more * 3)]
}

const agrees = async (c: Computer, s: Spec, loads: Loads, f: ReturnType<typeof fitFor>) => {
  const needed = f.freeNeededBytes
  const idle = await loadsWith(c, loads, c.m.capacityBytes)
  const usable = await loadsWith(c, loads, c.m.capacityBytes - IN_USE)
  const says =
    idle === "refused" ? "wont-fit" : usable === "usual" ? "fits" : usable === "smaller" ? "tight" : "unlikely"
  // Admission doesn't check the memory of a separate GPU, and a chat model can run partly on the CPU.
  const onGpu = s.kind === "llm" || c.gpuBytes === 0 ? 0 : loads.demands[0]!.acceleratorBytes
  const exceedsGpu = onGpu > 0 && onGpu + RESERVE_BYTES > c.gpuBytes
  expect(f.exceedsGpu, s.modelId).toBe(exceedsGpu)
  expect(f.fit, s.modelId).toBe(exceedsGpu && idle !== "refused" ? "unlikely" : says)
  if (idle !== "refused") expect(await loadsWith(c, loads, needed), s.modelId).not.toBe("refused")
  expect(await loadsWith(c, loads, needed - 1), s.modelId).toBe("refused")
}

test.each(computers)("on %s, every catalog model's verdict is what its load meets", async (_, c) => {
  let compared = 0
  for (const s of catalog.all()) {
    // Nothing on this computer runs it.
    if (s.kind !== "llm" && c.runs(s) === undefined) continue
    compared++
    const loads = await run(realLoads(s, c, []))
    await agrees(c, s, loads, fitFor(s, c.m, undefined, [], []))
    const peaks = seen(s, c, loads)
    await agrees(c, s, await run(realLoads(s, c, peaks)), fitFor(s, c.m, undefined, peaks, []))
  }
  expect(compared).toBeGreaterThan(10)
})

test.each([
  ["explicit", 4096],
  ["explicit", 6144],
  ["auto", 4096]
])(
  "a chat model asked for four requests in too little context loads as its verdict says (%s %d)",
  async (ctxMode, ctxSize) => {
    const chat = { ctxMode, ctxSize, parallel: "4" }
    for (const [, c] of computers) {
      const small = { ...c, m: { ...c.m, chat } }
      for (const s of catalog.all().filter((s) => s.kind === "llm")) {
        await agrees(small, s, await run(realLoads(s, small, [])), fitFor(s, small.m, undefined, [], []))
      }
    }
  }
)

const HEADERS: Readonly<Record<string, Uint8Array>> = {
  "Stable-Diffusion": safetensorsHeader(PICTURES.sd1),
  "Stable-Diffusion-XL": safetensorsHeader(PICTURES.sdxl)
}

/** The same files imported from Hugging Face. Of a chat model, only the load knows the header. */
const importOf = (s: Spec, header = s.kind === "image" ? HEADERS[s.family] : undefined) => {
  const preview: Spec = {
    ...s,
    modelId: "mine",
    trust: "user",
    artifacts: s.artifacts.map((a) => ({ ...a, sha256: "" }))
  }
  const target = targetOf(s, s.kind === "image" ? "stable-diffusion.cpp-metal" : "llama.cpp-cpu", true)
  for (const { filename, expectedSizeBytes } of s.artifacts) {
    if (filename === primary(s)?.filename && catalogGeometry(s) !== undefined) continue // realLoads writes it
    writeFileSync(join(target.dir, filename), header ?? "")
    truncateSync(join(target.dir, filename), expectedSizeBytes)
  }
  return { preview, target }
}

test("a picture model whose file names no known family is judged by what its load asks for", async () => {
  const s = catalog.byId("dreamshaper-8-lcm")!
  const { preview, target } = importOf(s, safetensorsHeader(PICTURES.refiner))
  const { imageLaunchOptions: _, ...added } = { ...preview, family: UNKNOWN_FAMILY }
  for (const [, c] of computers) {
    if (c.runs(s) === undefined) continue
    await agrees(c, s, await run(realLoads(s, c, [], target)), fitFor(added, c.m, undefined, [], []))
  }
})

test("a chat or picture model that is said to fit loads once it is imported", async () => {
  // A decision model's context depends on its header, so its figure before the download can be a little too low.
  const like = catalog.all().filter((s) => (s.kind === "llm" && !isDecision(s)) || s.family in HEADERS)
  expect(like.filter((s) => s.kind === "image").map((s) => s.modelId)).toEqual([
    "dreamshaper-8-lcm",
    "juggernaut-xl-v9"
  ])
  for (const s of like) {
    const { preview, target } = importOf(s)
    for (const [name, c] of computers) {
      if (!loadable(fitFor(preview, c.m, undefined, [], []).fit)) continue
      const loads = await run(realLoads(s, c, [], target))
      expect(await loadsWith(c, loads, c.m.capacityBytes - IN_USE), `${s.modelId} on ${name}`).not.toBe("refused")
    }
  }
})
