// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// What a media model is admitted with, idle recovery for it, and undoing its switches.
import { expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { primary } from "../../src/catalog/spec.ts"
import { AdmissionError } from "../../src/memory/admission.ts"
import { reserveBytes } from "../../src/memory/controller.ts"
import { type Demand, GIB, observedMargin } from "../../src/memory/estimate.ts"
import { NotInstalledError } from "../../src/runtime/errors.ts"
import { fitFor } from "../../src/runtime/fit.ts"
import { mediaShape, raiseToObserved } from "../../src/runtime/plan.ts"
import { catalogServiceDemand } from "../../src/runtime/serviceDemand.ts"
import { taskOf } from "../../src/runtime/target.ts"
import type { ObservedPeak } from "../../src/store/records.ts"
import { catalog, controller, StepHost, use, waitFor } from "./llmtest.ts"
import { capture } from "./logs.ts"
import {
  addPeer,
  MISSING_IMAGE,
  missingImageBoundary,
  newMissingImageService,
  newTestService,
  recordedMediaAdmission,
  SD_BACKEND
} from "./servicetest.ts"

const SHAPE = mediaShape(SD_BACKEND)
const BOUNDARY = missingImageBoundary()

const seen = (peakBytes: number, over: Partial<ObservedPeak> = {}): ObservedPeak => ({
  ...{ modelId: "", artifactSha256: "", launchShape: SHAPE, peakBytes, method: "footprint" },
  ...over
})

type ImageService = Awaited<ReturnType<typeof newMissingImageService>>

const observe = (f: ImageService, peakBytes: number, over: Partial<ObservedPeak> = {}) =>
  Effect.runPromise(
    f.store.recordObservedPeak(
      seen(Math.trunc(peakBytes), { modelId: MISSING_IMAGE, artifactSha256: primary(f.spec)!.sha256, ...over })
    )
  )

const demandOf = (f: ImageService, target = f.target) => Effect.runPromise(f.s.demand(target))

test("media models are admitted on their recorded demand", async () => {
  const recorded = recordedMediaAdmission()
  const cat = await catalog()
  expect(reserveBytes({ percent: 15, minimumGB: 8 }, recorded.capacityBytes)).toBe(recorded.reserveBytes)
  expect(recorded.models.map((m) => m.modelId)).toContain(MISSING_IMAGE)
  for (const m of recorded.models) {
    expect(catalogServiceDemand(cat, cat.byId(m.modelId)!, 0)).toEqual(m.demand)
    const host = new StepHost(60)
    const memory = controller(host)
    for (const [i, [id, demand]] of Object.entries(recorded.residents).entries()) {
      ;(await Effect.runPromise(memory.reserve(id, demand))).materialize(100 + i)
    }
    for (const { availableBytes, verdict } of m.verdicts) {
      host.avail = availableBytes
      const r = await Effect.runPromise(Effect.result(memory.checkAdmission(m.demand, [m.kind])))
      const got = Result.isSuccess(r) ? "admitted" : r.failure.reason
      expect([m.modelId, availableBytes, got]).toEqual([m.modelId, availableBytes, verdict])
    }
  }
})

test.each([
  ["one byte short", BOUNDARY - 1, undefined, AdmissionError],
  ["at its estimate", BOUNDARY, undefined, NotInstalledError],
  ["one byte short, once seen small", BOUNDARY - 1, GIB / 4, AdmissionError],
  ["at its estimate, once seen small", BOUNDARY, GIB / 4, NotInstalledError],
  ["at its estimate, once seen larger", BOUNDARY, BOUNDARY, AdmissionError]
])("a missing model is checked against memory before its files: %s", async (_, available, peak, refusal) => {
  const f = await newMissingImageService(available)
  if (peak !== undefined) await observe(f, peak)
  expect(await use(f.s, MISSING_IMAGE)).toBeInstanceOf(refusal)
  expect(f.cfg.active["image"]).toBe(refusal === NotInstalledError ? MISSING_IMAGE : undefined)
})

test("idle recovery stops idle runtimes to make room, never a busy one", async () => {
  const f = await newMissingImageService(BOUNDARY - GIB)
  const stt = await addPeer(f, "stt", 600 << 20)
  const llm = await addPeer(f, "llm", 2 * GIB)
  const busy = await addPeer(f, "tts", 4 * GIB, { idle: false })
  expect(await use(f.s, MISSING_IMAGE)).toBeInstanceOf(NotInstalledError)
  expect([stt, llm, busy]).toEqual([true, true, false].map((stopped) => ({ claimed: false, stopped })))
})

test("idle recovery stops nothing when that would not be enough", async () => {
  const f = await newMissingImageService(BOUNDARY - 4 * GIB)
  const stt = await addPeer(f, "stt", 600 << 20)
  expect(await use(f.s, MISSING_IMAGE)).toBeInstanceOf(AdmissionError)
  expect(stt).toEqual({ claimed: false, stopped: false })
})

test("idle recovery gives up when the stopped runtime's memory does not come back", async () => {
  const f = await newMissingImageService(BOUNDARY - GIB, { timeoutMs: 300, intervalMs: 20 })
  const llm = await addPeer(f, "llm", 2 * GIB, { freed: 0 })
  expect(await use(f.s, MISSING_IMAGE)).toBeInstanceOf(AdmissionError)
  expect(llm.stopped).toBe(true)
})

test("a peak above the estimate raises every pool, and one below it changes nothing", async () => {
  for (const percent of [1, 90, 100, 110, 400]) {
    const f = await newMissingImageService(60 * GIB)
    const estimate = await demandOf(f)
    const peak = Math.trunc((estimate.unifiedBytes * percent) / 100)
    await observe(f, peak)
    await observe(f, peak / 2)
    const raised = peak + observedMargin(peak)
    const got = await demandOf(f)
    if (raised <= estimate.unifiedBytes) expect(got).toEqual(estimate)
    else {
      expect([got.unifiedBytes, got.confidence]).toEqual([raised, "observed"])
      expect(got.hostBytes).toBeGreaterThanOrEqual(Math.max(raised, estimate.hostBytes))
      expect(got.acceleratorBytes).toBeGreaterThanOrEqual(Math.max(raised, estimate.acceleratorBytes))
    }
  }
})

test.each([
  ["this backend", [seen(20 * GIB)], true],
  ["before backends were told apart", [seen(20 * GIB, { launchShape: "default" })], true],
  ["both, the highest first", [seen(20 * GIB, { launchShape: "default" }), seen(9)], true],
  ["both, the highest last", [seen(9), seen(20 * GIB, { launchShape: "default" })], true],
  ["another backend", [seen(20 * GIB, { launchShape: mediaShape("other") })], false],
  ["something other than a footprint", [seen(20 * GIB, { method: "vmhwm" })], false],
  ["nothing", [seen(0)], false]
])("whether a peak of %s counts", (_, peaks, counts) => {
  const estimate: Demand = { unifiedBytes: GIB, hostBytes: GIB, acceleratorBytes: GIB, confidence: "estimated" }
  const want = counts ? 20 * GIB + observedMargin(20 * GIB) : GIB
  expect(raiseToObserved(estimate, peaks, SHAPE).unifiedBytes).toBe(want)
})

test("a peak counts for its own file only, and never for an import", async () => {
  const f = await newMissingImageService(60 * GIB)
  const estimate = await demandOf(f)
  await observe(f, 50 * GIB, { artifactSha256: "0".repeat(64) })
  expect(await demandOf(f)).toEqual(estimate)
  await observe(f, 50 * GIB)
  expect((await demandOf(f, { ...f.target, imported: true })).confidence).not.toBe("observed")
})

test("a failed peak read keeps the estimate and says so", async () => {
  const f = await newMissingImageService(60 * GIB)
  const estimate = await demandOf(f)
  await observe(f, 50 * GIB)
  await Effect.runPromise(f.store.close)
  const logs = capture()
  expect(await Effect.runPromise(f.s.demand(f.target).pipe(Effect.provide(logs.layer)))).toEqual(estimate)
  expect(logs.events("memory.observed-read-failed").length).toBe(1)
})

test.each([
  ["unified", true],
  ["separate", false]
])("with %s GPU memory every media model shows what admission asks for", async (_, unified) => {
  const cat = await catalog()
  for (const spec of cat.all().filter((s) => taskOf(s.kind) !== "")) {
    const estimate = catalogServiceDemand(cat, spec, 0)
    for (const peaks of [[], [seen(1 << 20)], [seen(estimate.unifiedBytes * 2), seen(9, { launchShape: "default" })]]) {
      const demand = raiseToObserved(estimate, peaks, SHAPE)
      const fit = fitFor(spec, { totalGb: 64, unified }, undefined, peaks, cat.plannableFeedPeaks(spec))
      expect(fit.demandBytes, spec.modelId).toBe(unified ? demand.unifiedBytes : demand.hostBytes)
      expect(fit.minVramGb).toBe(Math.ceil(fit.demandBytes / GIB))
      expect(fit.gpuMemoryGb).toBe(unified ? 0 : Math.ceil(demand.acceleratorBytes / GIB))
    }
  }
})

test("a switch is judged with the running model's memory, and undone when that does not come free", async () => {
  const host = new StepHost(30)
  const logs = capture()
  const hooks = { settleMs: 300, settleStepMs: 20 }
  const { s, cfg } = await newTestService(controller(host), { hooks }, logs.layer)
  const measuredAt = () =>
    logs.events("runtime.memory-admission-rejected").map((e) => e.attrs["measured_available_bytes"])
  await use(s, "a")
  host.avail = 10 * GIB
  expect(await use(s, "b")).toBeInstanceOf(AdmissionError)
  expect(measuredAt()).toEqual([10 * GIB + GIB + 4])

  logs.clear()
  const installs: Array<boolean> = []
  const gate = s.d.gate!
  s.d.gate = (id, install) => (installs.push(install), gate(id, install))
  host.avail = 11.5 * GIB
  expect(await use(s, "b")).toBeInstanceOf(AdmissionError)
  expect(measuredAt()).toEqual([11.5 * GIB])
  expect(cfg.active["stt"]).toBe("a")
  host.avail = 30 * GIB
  await waitFor("the restored model", () => s.running() === "a")
  expect(installs).not.toContain(false)
}, 30_000)
