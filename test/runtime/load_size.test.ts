// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// A chat model loads smaller, then into the reserve, before it is refused for memory.
import { expect, setSystemTime, test } from "bun:test"
import { Effect } from "effect"
import { join } from "node:path"
import { primary } from "../../src/catalog/spec.ts"
import { AdmissionError } from "../../src/memory/admission.ts"
import { Controller } from "../../src/memory/controller.ts"
import { GIB, launchShape } from "../../src/memory/estimate.ts"
import { CPU_ONLY } from "../../src/placement/placement.ts"
import { hostPlacement } from "../../src/runtime/hostPlacement.ts"
import { IdleRecovery } from "../../src/runtime/recovery.ts"
import type { Config } from "../../src/store/config.ts"
import { writeMoEGGUF } from "../placement/placementtest.ts"
import { controller, MODEL_A, MODEL_B, newTestLLM, NO_ENGINE, run, StepHost, use } from "./llmtest.ts"
import { capture } from "./logs.ts"
import { addPeer } from "./servicetest.ts"
import { afterTest } from "../tempDirs.ts"

class Mac extends StepHost {
  readonly reportsPressure = true
}

/** How MODEL_A loads with this much available: its context, whether it is reduced, and whether it took from the reserve. */
const loadWith = async (host: StepHost, settings: Partial<Config> = {}) => {
  const memory = controller(host)
  const { m } = await newTestLLM(memory)
  m.setConfig({ ...m.config(), ctxSize: 32768, ...settings })
  const refused = await use(m, MODEL_A)
  if (refused !== undefined) return refused
  const { plan } = m.running()
  return [plan!.ctxSize, plan!.reduced, plan!.promptCacheMiB, memory.tight()]
}

test.each([
  ["plenty", 48, [32768, false, 2048, false]],
  ["too little for the prompt cache", 22, [32768, true, 0, false]],
  ["too little for the whole context", 19, [16384, true, 0, false]],
  ["less than any size leaves the reserve", 14, [8192, true, 0, true]]
])("with %s free", async (_, available, want) => {
  expect(await loadWith(new Mac(available))).toEqual(want)
})

test("a context someone fixed is kept, in the reserve if need be", async () => {
  expect(await loadWith(new Mac(16), { ctxMode: "explicit" })).toEqual([32768, true, 0, true])
})

test("four requests asked for in the context of two load as two", async () => {
  const logs = capture()
  const { m } = await newTestLLM(controller(new Mac(48)), {}, logs.layer)
  m.setConfig({ ...m.config(), ctxSize: 4096, ctxMode: "explicit", parallel: "4" })
  expect(await use(m, MODEL_A)).toBeUndefined()
  expect(logs.events("runtime.slots-reduced").map((r) => r.ann)).toMatchObject([
    { asked_slots: 4, slots: 2, ctx_size: 4096 }
  ])
  expect(m.running().plan).toMatchObject({ ctxSize: 4096, parallel: { slots: 2, asked: 4 }, reduced: false })
})

test("a refusal gives the figures of the smallest load", async () => {
  const refused = await loadWith(new Mac(8))
  expect(refused).toBeInstanceOf(AdmissionError)
  const { permanent, requestedBytes, reserveBytes } = refused as AdmissionError
  expect([permanent, requestedBytes < 9 * GIB, reserveBytes]).toEqual([false, true, Math.trunc((9.6 * GIB) / 3)])
})

test("a system that doesn't report its pressure keeps the whole reserve", async () => {
  expect(await loadWith(new StepHost(14))).toBeInstanceOf(AdmissionError)
})

test("a preview answers as the load would", async () => {
  const { m } = await newTestLLM(controller(new Mac(14)))
  const { preview, demand } = await run(m.previewAdmission(MODEL_A, false))
  expect([preview.err, demand.tight]).toEqual([undefined, true])
})

/** Makes the host's memory follow the chat model: what a load takes, and what its stop makes available again. */
const followLoads = (mem: Controller, host: StepHost, taken: number, returned: number) => {
  const { materialize, release } = mem
  mem.materialize = (...args) => {
    materialize.apply(mem, args)
    if (args[0] === "llm") host.avail -= taken
  }
  mem.release = (...args) => {
    release.apply(mem, args)
    if (args[0] === "llm") host.avail += returned
  }
}

/** Lets the time between two restarts at the usual size pass. */
const passInterval = () => {
  setSystemTime(Date.now() + 6 * 60_000)
  afterTest(() => void setSystemTime())
}

/**
 * MODEL_B on a 16 GiB Mac with a 3 GiB reserve, loaded without its prompt cache with 10.1 GiB free. As measured on
 * one: the usual load needs 8.3 GiB, the smaller one 6.3. That takes 3.4 GiB of free memory, and its stop returns 4.
 */
const smallMac = async () => {
  const host = new Mac(10.12)
  host.topology = () => ({ unified: true, systemCapacity: 16 * GIB, gpuWorkingSetBytes: 11_452_547_072 })
  const system = { percent: 10, minimumGB: 3 }
  const sampler = () => Effect.succeed(8_626_634_752)
  const mem = new Controller({ host, system, bypass: false, sampler, nvidia: () => false })
  followLoads(mem, host, 3.43 * GIB, 4.05 * GIB)
  const logs = capture()
  const hooks = { settleMs: 60, settleStepMs: 20 }
  const { m, store } = await newTestLLM(mem, { recovery: new IdleRecovery(mem), hooks }, logs.layer)
  m.setConfig({ ...m.config(), ctxSize: 16_384, ctxMode: "explicit", active: { llm: MODEL_B } })
  const artifactSha256 = primary(m.d.catalog.byId(MODEL_B)!)!.sha256
  const { launch } = await run(m.plan(MODEL_B))
  const peak = { modelId: MODEL_B, artifactSha256, launchShape: launchShape(launch), method: "footprint" }
  await run(store.recordObservedPeak({ ...peak, peakBytes: 8_937_013_248 }))
  /** Sends a request, and says whether the model has its usual load after it. */
  const ask = async () => {
    expect(await use(m, MODEL_B)).toBeUndefined()
    return m.running().plan?.reduced === false
  }
  expect(await ask()).toBe(false)
  return { m, mem, host, ask, loads: () => logs.events("runtime.starting").length }
}

test("a chat model loaded small isn't stopped for a usual load that its stop can't make room for", async () => {
  const { mem, ask, loads } = await smallMac()
  expect(mem.reserved().get("llm")).toBe(6_789_529_600)
  expect([await ask(), await ask(), loads()]).toEqual([false, false, 1])
})

test("a chat model loaded small gets its usual load once there is room", async () => {
  const { host, ask, loads } = await smallMac()
  host.avail += 1.5 * GIB
  expect([await ask(), loads()]).toEqual([false, 1])
  host.avail += 1 * GIB
  expect([await ask(), await ask(), loads()]).toEqual([true, true, 2])
})

test("a load beside another one doesn't say what its own stop returns", async () => {
  const { mem, host, m, ask, loads } = await smallMac()
  await run(m.unload(MODEL_B, 0))
  host.avail = 10.12 * GIB
  const other = await run(mem.reserve("image", { unifiedBytes: 1, hostBytes: 1, acceleratorBytes: 1, confidence: "" }))
  expect(await ask()).toBe(false)
  other.release()
  host.avail += 2.5 * GIB
  expect([await ask(), loads()]).toEqual([false, 2])
})

test("memory that goes before the stop leaves the model loaded", async () => {
  const { mem, host, ask, loads } = await smallMac()
  host.avail += 2.5 * GIB
  const { checkRegrowth } = mem
  mem.checkRegrowth = (...args) =>
    Effect.tap(checkRegrowth.apply(mem, args), () => Effect.sync(() => void (host.avail -= 2.5 * GIB)))
  expect([await ask(), await ask(), loads()]).toEqual([false, false, 1])
  mem.checkRegrowth = checkRegrowth
  host.avail += 2.5 * GIB
  expect([await ask(), loads()]).toEqual([true, 2])
})

test("a try that failed is repeated only with more memory than it expected", async () => {
  const { mem, host, ask, loads } = await smallMac()
  const { release } = mem
  /** Another program takes memory as soon as the model stops. */
  let lost = 2.5 * GIB
  mem.release = (...args) => {
    release.apply(mem, args)
    host.avail -= lost
    lost = 0
  }
  host.avail += 2.5 * GIB
  expect([await ask(), loads()]).toEqual([false, 2])
  // The same swing again, and again.
  const low = host.avail
  for (let i = 0; i < 3; i++) {
    passInterval()
    host.avail = low + 2.5 * GIB
    expect([await ask(), loads()]).toEqual([false, 2])
    host.avail = low
    expect([await ask(), loads()]).toEqual([false, 2])
  }
  host.avail = low + 4 * GIB
  expect([await ask(), loads()]).toEqual([true, 3])
})

test.each([
  ["now", 14, 64],
  ["ever", 12.5, 13]
])("a computer without a GPU shrinks a load its placement has no room for %s", async (_, available, total) => {
  const host = new StepHost(available)
  host.topology = () => ({ unified: true, systemCapacity: total * GIB, gpuWorkingSetBytes: 0 })
  const memory = controller(host)
  const { m, models, store } = await newTestLLM(memory)
  const { filename, expectedSizeBytes } = primary(m.d.catalog.byId(MODEL_B)!)!
  writeMoEGGUF(join(models, filename), expectedSizeBytes)
  m.setPlacementSource(await run(hostPlacement({ store, deviceId: "d", platform: CPU_ONLY, memory, ...NO_ENGINE })))
  m.setConfig({ ...m.config(), ctxSize: 32768 })
  expect(await use(m, MODEL_B)).toBeUndefined()
  expect(m.running().plan?.reduced).toBe(true)
})

test("a restart at the usual size waits for the memory of the model it stops", async () => {
  const host = new StepHost(18)
  const mem = controller(host)
  const taken = 6 * GIB
  followLoads(mem, host, taken, 0)
  const { m } = await newTestLLM(mem, { recovery: new IdleRecovery(mem), hooks: { settleMs: 2000, settleStepMs: 20 } })
  m.setConfig({ ...m.config(), ctxSize: 32768 })
  await use(m, MODEL_A)
  expect(m.running().plan?.reduced).toBe(true)
  host.avail += 8 * GIB
  const release = mem.release.bind(mem)
  mem.release = (id, entry) => {
    release(id, entry)
    setTimeout(() => (host.avail += taken), 150)
  }
  expect(await use(m, MODEL_A)).toBeUndefined()
  expect(m.running().plan?.reduced).toBe(false)
})

/** MODEL_A's runtime with an idle 4 GiB image model beside it. */
const besideIdleImage = async (host: StepHost) => {
  const mem = controller(host)
  const recovery = new IdleRecovery(mem)
  recovery.settleTimeoutMs = 300
  recovery.settleIntervalMs = 20
  const { m } = await newTestLLM(mem, { recovery })
  m.setConfig({ ...m.config(), ctxSize: 32768 })
  recovery.add(m)
  return { m, mem, image: await addPeer({ mem, host, recovery }, "image", 4 * GIB) }
}

test("idle models stop before a load takes from the reserve", async () => {
  const host = new Mac(48)
  const { m, mem, image } = await besideIdleImage(host)
  host.avail = 11.5 * GIB
  expect(await use(m, MODEL_A)).toBeUndefined()
  expect([mem.tight(), image.stopped]).toEqual([true, true])
})

test.each([new Mac(48), new StepHost(48)])("a load refused at any size stops nothing", async (host) => {
  const { m, image } = await besideIdleImage(host)
  host.avail = 5 * GIB
  expect(await use(m, MODEL_A)).toBeInstanceOf(AdmissionError)
  expect(image.stopped).toBe(false)
})

test("a switch counts both the model it replaces and the idle ones it can stop", async () => {
  const host = new StepHost(48)
  const { m, mem, image } = await besideIdleImage(host)
  await use(m, MODEL_B)
  const held = mem.reserved().get("llm")!
  host.avail = 13 * GIB
  const release = mem.release.bind(mem)
  mem.release = (id, entry) => {
    release(id, entry)
    if (id === "llm" && entry.projected === held) host.avail += held
  }
  expect(await use(m, MODEL_A)).toBeUndefined()
  expect(image.stopped).toBe(true)
})

test("a load that no longer fits when it starts is sized again", async () => {
  const host = new StepHost(23.2)
  const mem = controller(host)
  const { m } = await newTestLLM(mem, { recovery: new IdleRecovery(mem) })
  m.setConfig({ ...m.config(), ctxSize: 32768 })
  const reserve = mem.reserve.bind(mem)
  mem.reserve = (id, demand) => {
    host.avail = 22.5 * GIB
    return reserve(id, demand)
  }
  expect(await use(m, MODEL_A)).toBeUndefined()
  expect(m.running().plan?.reduced).toBe(true)
})

test("without its prompt cache a model counts for less than its peak with one", async () => {
  const { m, store } = await newTestLLM(controller(new StepHost(22)))
  m.setConfig({ ...m.config(), ctxSize: 32768, ctxMode: "explicit" })
  const { demand, launch } = await run(m.plan(MODEL_A))
  const artifactSha256 = primary(m.d.catalog.byId(MODEL_A)!)!.sha256
  const peakBytes = demand.unifiedBytes + GIB / 4
  const peak = { modelId: MODEL_A, artifactSha256, launchShape: launchShape(launch), method: "footprint", peakBytes }
  await run(store.recordObservedPeak(peak))
  expect(await use(m, MODEL_A)).toBeUndefined()
  expect(m.running().plan?.promptCacheMiB).toBe(0)
})

test("a peak saved before the prompt cache filled doesn't win that cache a place in the reserve", async () => {
  const host = new Mac(48)
  const memory = controller(host)
  const { m, store } = await newTestLLM(memory)
  m.setConfig({ ...m.config(), ctxSize: 8192, ctxMode: "explicit" })
  const { demand, launch } = await run(m.plan(MODEL_A))
  const artifactSha256 = primary(m.d.catalog.byId(MODEL_A)!)!.sha256
  const peak = { modelId: MODEL_A, artifactSha256, launchShape: launchShape(launch), method: "footprint" }
  // As earlier versions saved it, on a computer with room for the whole load.
  await run(store.recordObservedPeak({ ...peak, peakBytes: demand.unifiedBytes - 3 * GIB }))
  const kept = memory.reserveBytes() / 3
  host.avail = demand.unifiedBytes - 1 * GIB + kept
  expect(await use(m, MODEL_A)).toBeUndefined()
  expect([m.running().plan?.promptCacheMiB, memory.tight()]).toEqual([0, true])
  expect(host.avail - memory.reserved().get("llm")!).toBeGreaterThanOrEqual(kept)
})
