// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// What the pages and commands say of a model, against what its load would meet on that computer.
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { truncateSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { loadSync } from "../../src/backends/definition.ts"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { catalogGeometry } from "../../src/catalog/geometry.ts"
import { isDecision, type Spec } from "../../src/catalog/spec.ts"
import { LOAD_DEFAULTS } from "../../src/conf/conf.ts"
import { type Demand, GIB, launchShape } from "../../src/memory/estimate.ts"
import { loadable, type Machine } from "../../src/memory/machine.ts"
import { fromSpec } from "../../src/models/fromSpec.ts"
import { CPU_ONLY, DISCRETE, UNIFIED } from "../../src/placement/placement.ts"
import { fitFor } from "../../src/runtime/fit.ts"
import { LlmPlanner } from "../../src/runtime/llmPlan.ts"
import { chooseLoad } from "../../src/runtime/loadSize.ts"
import { mediaShape } from "../../src/runtime/plan.ts"
import { serviceDemand } from "../../src/runtime/serviceDemand.ts"
import type { Target } from "../../src/runtime/target.ts"
import { emptyConfig } from "../../src/store/config.ts"
import type { Store } from "../../src/store/handle.ts"
import type { ObservedPeak } from "../../src/store/records.ts"
import { failureOf, run } from "../effects.ts"
import { controllerOf, FakeHost, mac, pc } from "../memory/memorytest.ts"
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

const MEDIA: Readonly<Record<string, readonly [mac: string, pc: string]>> = {
  stt: ["whisper.cpp-metal", "whisper.cpp-cpu"],
  tts: ["tts-server", "tts-server"],
  image: ["stable-diffusion.cpp-metal", "stable-diffusion.cpp-vulkan"],
  video: ["stable-diffusion.cpp-metal", "stable-diffusion.cpp-vulkan"]
}
const backendOf = (s: Spec, { unified }: Machine) => MEDIA[s.kind]?.[unified ? 0 : 1] ?? "llama.cpp-cpu"

/** The loads a request would try, by the planner and demand that the gateway uses. */
const realLoads = (
  s: Spec,
  m: Machine,
  peaks: ReadonlyArray<ObservedPeak>,
  target?: Target
): Effect.Effect<Array<Demand>, unknown> => {
  const store = withPeaks(peaks)
  if (s.kind !== "llm") {
    return Effect.map(serviceDemand(catalog, store, target ?? targetOf(s, backendOf(s, m))), (d) => [d])
  }
  const platform = m.unified ? UNIFIED : m.ownGpuBytes > 0 ? DISCRETE : CPU_ONLY
  const deps = { catalog, store, modelsDir: tempDir(), memoryGB: m.totalGb }
  const planner = new LlmPlanner(
    { ...deps, ctxOverride: 0, modelFileOverride: "", portOverride: 0 },
    { config: () => ({ ...emptyConfig(), ...LOAD_DEFAULTS }), device: () => Effect.succeed({ platform }) }
  )
  // What the installed file's header would say.
  planner["geometryFor"] = () => catalogGeometry(s)
  return Effect.gen(function* () {
    const full = yield* planner.plan(s.modelId, target)
    const plans = [full]
    for (const reduction of planner.reductions(full, target)) {
      plans.push(yield* planner.plan(s.modelId, target, reduction))
    }
    return yield* Effect.forEach(plans, (plan) => planner.demandFor(s.modelId, plan, target))
  })
}

/** How a request meets a computer with this much free: at its usual size, smaller or into the reserve, or refused. */
const loadsWith = async (m: Machine, loads: ReadonlyArray<Demand>, free: number) => {
  const topology = { unified: m.unified, systemCapacity: m.capacityBytes, gpuWorkingSetBytes: m.gpuLimitBytes }
  const memory = controllerOf(Object.assign(new FakeHost(topology, free), { reportsPressure: m.unified }))
  const [usual, ...smaller] = loads.map((demand) => Effect.succeed({ demand }))
  const { demand } = await run(chooseLoad({ memory }, "llm", [usual!, ...smaller]))
  if ((await failureOf(memory.checkAdmission(demand, ["llm"]))) !== undefined) return "refused"
  return demand === loads[0] ? "usual" : "smaller"
}

const machines: Array<[string, Machine]> = [
  ...[8, 16, 24, 32, 64].map((gib): [string, Machine] => [`a Mac of ${gib} GiB`, mac(gib)]),
  ...[8, 9, 12, 16, 18, 32, 64].map((gib): [string, Machine] => [`${gib} GiB without a GPU`, pc(gib)]),
  ...[
    [16, 8],
    [16, 24],
    [32, 12],
    [64, 24]
  ].map(([gib, gpu]): [string, Machine] => [`${gib} GiB beside a GPU of ${gpu}`, pc(gib!, gpu)])
].map(([name, m]) => [
  name,
  {
    ...m,
    backendOf: (s) => {
      const backendId = backendOf(s, m)
      return { backendId, cpuOnly: backendId.endsWith("-cpu") && process.platform !== "darwin" }
    }
  }
])

const peak = (launch: string, peakBytes: number): ObservedPeak => ({
  ...{ modelId: "", artifactSha256: "", method: "footprint", launchShape: launch, peakBytes }
})

/** Peaks that count for this model on this computer, one of them for only its usual load, and one that counts nowhere. */
const seen = (s: Spec, m: Machine, loads: ReadonlyArray<Demand>) => {
  const more = Math.round(Math.max(...loads.map((d) => d.unifiedBytes)) * 1.3)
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
      : [mediaShape(backendOf(s, m))]
  return [...shapes.map((shape) => peak(shape, more)), peak(mediaShape("another"), more * 3)]
}

const agrees = async (m: Machine, s: Spec, loads: ReadonlyArray<Demand>, f: ReturnType<typeof fitFor>) => {
  const needed = f.freeNeededBytes
  const idle = await loadsWith(m, loads, m.capacityBytes)
  const usable = await loadsWith(m, loads, m.capacityBytes - IN_USE)
  const says =
    idle === "refused" ? "wont-fit" : usable === "usual" ? "fits" : usable === "smaller" ? "tight" : "unlikely"
  // Admission doesn't check the memory of a separate GPU.
  expect(f.exceedsGpu && idle !== "refused" ? "unlikely" : says, s.modelId).toBe(f.fit)
  if (idle !== "refused") expect(await loadsWith(m, loads, needed), s.modelId).not.toBe("refused")
  expect(await loadsWith(m, loads, needed - 1), s.modelId).toBe("refused")
}

test.each(machines)("on %s, every catalog model's verdict is what its load meets", async (_, m) => {
  for (const s of catalog.all()) {
    const loads = await run(realLoads(s, m, []))
    await agrees(m, s, loads, fitFor(s, m, undefined, [], []))
    const peaks = seen(s, m, loads)
    await agrees(m, s, await run(realLoads(s, m, peaks)), fitFor(s, m, undefined, peaks, []))
  }
})

const HEADERS: Readonly<Record<string, Uint8Array>> = {
  "Stable-Diffusion": safetensorsHeader(PICTURES.sd1),
  "Stable-Diffusion-XL": safetensorsHeader(PICTURES.sdxl)
}

/** The same files imported from Hugging Face. Of a chat model, only the load knows the header. */
const importOf = (s: Spec) => {
  const preview: Spec = {
    ...s,
    modelId: "mine",
    trust: "user",
    artifacts: s.artifacts.map((a) => ({ ...a, sha256: "" }))
  }
  const target = targetOf(s, s.kind === "image" ? "stable-diffusion.cpp-metal" : "llama.cpp-cpu", true)
  for (const { filename, expectedSizeBytes } of s.artifacts) {
    writeFileSync(join(target.dir, filename), (s.kind === "image" ? HEADERS[s.family] : undefined) ?? "")
    truncateSync(join(target.dir, filename), expectedSizeBytes)
  }
  return { preview, target }
}

test("a chat or picture model that is said to fit loads once it is imported", async () => {
  // A decision model's context depends on its header, so its figure before the download can be a little too low.
  const like = catalog.all().filter((s) => (s.kind === "llm" && !isDecision(s)) || s.family in HEADERS)
  expect(like.filter((s) => s.kind === "image").map((s) => s.modelId)).toEqual([
    "dreamshaper-8-lcm",
    "juggernaut-xl-v9"
  ])
  for (const s of like) {
    const { preview, target } = importOf(s)
    for (const [name, m] of machines) {
      if (!loadable(fitFor(preview, m, undefined, [], []).fit)) continue
      const loads = await run(realLoads(s, m, [], target))
      expect(await loadsWith(m, loads, m.capacityBytes - IN_USE), `${s.modelId} on ${name}`).not.toBe("refused")
    }
  }
})
