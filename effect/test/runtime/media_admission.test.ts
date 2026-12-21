// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/runtime media_admission_test.go, media_observed_test.go, the service cases of
// admission_events_test.go and close_cancels_test.go: what a media model is admitted with, idle
// recovery for it, and what its switches log.
import { expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { primary, type Spec } from "../../src/catalog/spec.ts"
import { AdmissionError } from "../../src/memory/admission.ts"
import { reserveBytes } from "../../src/memory/controller.ts"
import { type Demand, GIB, observedMargin } from "../../src/memory/estimate.ts"
import { NotInstalledError, type RuntimeFailure } from "../../src/runtime/errors.ts"
import { fitFor } from "../../src/runtime/fit.ts"
import { mediaShape, raiseToObserved } from "../../src/runtime/plan.ts"
import { catalogServiceDemand, type Service } from "../../src/runtime/service.ts"
import type { Target } from "../../src/runtime/target.ts"
import type { ObservedPeak } from "../../src/store/records.ts"
import type { Store } from "../../src/store/handle.ts"
import { capture, checkRejected } from "./logs.ts"
import { catalog, controller, run, sleep, StepHost } from "./llmtest.ts"
import {
  FakePeer,
  MISSING_IMAGE,
  mediaAdmissionGolden,
  missingImageBoundary,
  newLoggedService,
  newMissingImageService,
  SD_BACKEND,
  tryAcquire
} from "./servicetest.ts"

const host = (bytes: number) => {
  const h = new StepHost(0)
  h.avail = bytes
  return h
}
const isAdmission = (r: Result.Result<unknown, RuntimeFailure>) =>
  Result.isFailure(r) && r.failure instanceof AdmissionError
const isNotInstalled = (r: Result.Result<unknown, RuntimeFailure>) =>
  Result.isFailure(r) && r.failure instanceof NotInstalledError

test("TestMediaAdmissionGolden", async () => {
  const g = mediaAdmissionGolden()
  const cat = await catalog()
  expect(reserveBytes({ percent: 15, minimumGB: 8 }, g.capacityBytes)).toBe(g.reserveBytes)
  expect([g.capacityBytes, g.gpuWorkingSetBytes]).toEqual([64 * GIB, 48 * GIB])
  let seen = 0
  for (const m of g.models) {
    const spec = cat.byId(m.modelId)
    expect(spec).toBeDefined()
    expect(catalogServiceDemand(cat, spec!, 0)).toEqual(m.demand)
    const h = host(60 * GIB)
    const c = controller(h)
    let pid = 100
    for (const [id, d] of Object.entries(g.residents)) {
      const r = await Effect.runPromise(c.reserve(id, d))
      r.materialize(++pid)
    }
    for (const v of m.verdicts) {
      h.avail = v.availableBytes
      const r = await Effect.runPromise(Effect.result(c.checkAdmission(m.demand, [m.kind])))
      const got = Result.isSuccess(r) ? "admitted" : r.failure.reason
      expect(`${m.modelId} at ${v.availableBytes}: ${got}`).toBe(`${m.modelId} at ${v.availableBytes}: ${v.verdict}`)
    }
    if (m.modelId === MISSING_IMAGE) seen++
  }
  expect(seen).toBe(1)
})

test("TestServiceMissingCatalogImageChecksFitFirst", async () => {
  const boundary = missingImageBoundary()
  for (const [avail, wantFit] of [
    [boundary - 1, false],
    [(41 * GIB) / 2, false],
    [boundary, true],
    [27 * GIB, true]
  ] as const) {
    const { s, activated } = await newMissingImageService(host(avail))
    const r = await tryAcquire(s, MISSING_IMAGE)
    expect([avail, wantFit ? isNotInstalled(r) : isAdmission(r)]).toEqual([avail, true])
    expect(activated.length > 0).toBe(wantFit)
  }
}, 30_000)

test("TestIdleRecoveryStopsIdlePeers", async () => {
  const boundary = missingImageBoundary()
  const h = host(boundary - GIB)
  const { s, mem, recovery, activated } = await newMissingImageService(h, {})
  const stt = await FakePeer.make(mem, h, "stt", 600 << 20, true)
  const llm = await FakePeer.make(mem, h, "llm", 2 * GIB, true)
  const busy = await FakePeer.make(mem, h, "tts", 4 * GIB, false)
  for (const p of [stt, llm, busy]) recovery!.add(p)
  expect(isNotInstalled(await tryAcquire(s, MISSING_IMAGE))).toBe(true)
  expect([stt.stopped, llm.stopped, busy.stopped]).toEqual([true, true, false])
  expect([stt.claimed, llm.claimed]).toEqual([false, false])
  expect(activated).toEqual([`image:${MISSING_IMAGE}`])
}, 30_000)

test("TestIdleRecoveryKeepsPeersWhenItCannotHelp: not enough to free", async () => {
  const boundary = missingImageBoundary()
  const h = host(boundary - 4 * GIB)
  const { s, mem, recovery, activated } = await newMissingImageService(h, {})
  const stt = await FakePeer.make(mem, h, "stt", 600 << 20, true)
  recovery!.add(stt)
  expect(isAdmission(await tryAcquire(s, MISSING_IMAGE))).toBe(true)
  expect([stt.stopped, stt.claimed]).toEqual([false, false])
  expect(activated).toEqual([])
}, 30_000)

test("TestIdleRecoveryKeepsPeersWhenItCannotHelp: memory does not settle", async () => {
  const boundary = missingImageBoundary()
  const h = host(boundary - GIB)
  const { s, mem, recovery } = await newMissingImageService(h, { settleTimeoutMs: 300, settleIntervalMs: 20 })
  const llm = await FakePeer.make(mem, h, "llm", 2 * GIB, true)
  llm.freed = 0
  recovery!.add(llm)
  expect(isAdmission(await tryAcquire(s, MISSING_IMAGE))).toBe(true)
  expect(llm.stopped).toBe(true)
}, 30_000)

// ---- media_observed_test.go

const imageTarget = async (s: Service): Promise<{ readonly target: Target; readonly spec: Spec }> => {
  const target = (await run(s.d.gate!(MISSING_IMAGE, false))).target!
  const spec = s.d.catalog.byId(MISSING_IMAGE)!
  expect(primary(spec)?.sha256 ?? "").not.toBe("")
  return { target, spec }
}

const observe = (st: Store, spec: Spec, shape: string, peak: number) =>
  Effect.runPromise(
    st.recordObservedPeak({
      modelId: spec.modelId,
      artifactSha256: primary(spec)!.sha256,
      launchShape: shape,
      peakBytes: peak,
      method: "footprint"
    })
  )

const withMargin = (peak: number) => peak + observedMargin(peak)
const demand = (s: Service, t: Target) => Effect.runPromise(s.demand(t))

test("TestAMediaModelSeenSmallIsNotAdmittedBelowItsEstimate", async () => {
  for (const percent of [1, 10, 25, 50, 75, 90, 100, 110, 125, 150, 200, 400]) {
    const { s, store } = await newMissingImageService(host(60 * GIB))
    const { target, spec } = await imageTarget(s)
    const estimate = await demand(s, target)
    const peak = Math.trunc((estimate.unifiedBytes * percent) / 100)
    await observe(store, spec, mediaShape(SD_BACKEND), peak)
    const got = await demand(s, target)
    const want = Math.max(estimate.unifiedBytes, withMargin(peak))
    expect(got.unifiedBytes).toBe(want)
    expect(got.hostBytes).toBeGreaterThanOrEqual(estimate.hostBytes)
    expect(got.acceleratorBytes).toBeGreaterThanOrEqual(estimate.acceleratorBytes)
    const raised = withMargin(peak) > estimate.unifiedBytes
    expect(got.confidence === "observed").toBe(raised)
    if (!raised) expect(got).toEqual(estimate)
    else {
      expect(got.hostBytes).toBeGreaterThanOrEqual(want)
      expect(got.acceleratorBytes).toBeGreaterThanOrEqual(want)
    }
  }
}, 60_000)

test("TestASmallPeakDoesNotMoveTheAdmissionBoundary", async () => {
  const boundary = missingImageBoundary()
  const h = host(boundary - 1)
  const { s, store } = await newMissingImageService(h)
  const { spec } = await imageTarget(s)
  await observe(store, spec, mediaShape(SD_BACKEND), GIB / 4)
  expect(isAdmission(await tryAcquire(s, MISSING_IMAGE))).toBe(true)
  h.avail = boundary
  expect(isNotInstalled(await tryAcquire(s, MISSING_IMAGE))).toBe(true)
}, 30_000)

test("TestAMediaModelSeenLargerIsRefusedOnThat", async () => {
  const { s, store } = await newMissingImageService(host(missingImageBoundary()))
  const { target, spec } = await imageTarget(s)
  expect(isNotInstalled(await tryAcquire(s, MISSING_IMAGE))).toBe(true)
  await observe(store, spec, mediaShape(SD_BACKEND), (await demand(s, target)).unifiedBytes + 4 * GIB)
  expect(isAdmission(await tryAcquire(s, MISSING_IMAGE))).toBe(true)
}, 30_000)

test("TestAMediaModelSeenLargerStopsIdlePeers", async () => {
  const h = host(missingImageBoundary())
  const { s, store, mem, recovery } = await newMissingImageService(h, {})
  const { target, spec } = await imageTarget(s)
  const peer = await FakePeer.make(mem, h, "llm", 8 * GIB, true)
  recovery!.add(peer)
  expect(isNotInstalled(await tryAcquire(s, MISSING_IMAGE))).toBe(true)
  expect(peer.stopped).toBe(false) // its estimate fitted
  const estimate = (await demand(s, target)).unifiedBytes
  await observe(store, spec, mediaShape(SD_BACKEND), estimate + GIB)
  expect((await demand(s, target)).unifiedBytes).toBeGreaterThan(estimate)
  expect(isNotInstalled(await tryAcquire(s, MISSING_IMAGE))).toBe(true)
  expect(peer.stopped).toBe(true)
}, 30_000)

test("TestTheHighestPeakCountsNotTheLast", async () => {
  const { s, store } = await newMissingImageService(host(60 * GIB))
  const { target, spec } = await imageTarget(s)
  const high = (await demand(s, target)).unifiedBytes * 2
  for (const peak of [high / 4, high, high / 2]) await observe(store, spec, mediaShape(SD_BACKEND), Math.trunc(peak))
  expect((await demand(s, target)).unifiedBytes).toBe(withMargin(high))
  // Even if the store didn't keep only the highest, and the order of the rows doesn't matter.
  const shape = mediaShape(SD_BACKEND)
  const p = (launchShape: string, peakBytes: number): ObservedPeak => ({
    modelId: "",
    artifactSha256: "",
    launchShape,
    peakBytes,
    method: "footprint"
  })
  const zero: Demand = { unifiedBytes: 0, hostBytes: 0, acceleratorBytes: 0, confidence: "" }
  for (const peaks of [
    [p(shape, 9), p("default", 3 * GIB)],
    [p("default", 3 * GIB), p(shape, 9)]
  ]) {
    expect(raiseToObserved(zero, peaks, shape).unifiedBytes).toBe(withMargin(3 * GIB))
  }
}, 30_000)

test("TestWhichPeaksCount", () => {
  const peak = 20 * GIB
  const estimate: Demand = { unifiedBytes: GIB, hostBytes: GIB, acceleratorBytes: GIB, confidence: "estimated" }
  const shape = mediaShape(SD_BACKEND)
  const p = (launchShape: string, peakBytes: number, method: string): ObservedPeak => ({
    modelId: "",
    artifactSha256: "",
    launchShape,
    peakBytes,
    method
  })
  for (const [name, row, raises] of [
    ["this backend", p(shape, peak, "footprint"), true],
    ["from before backends were told apart", p("default", peak, "footprint"), true],
    ["another backend", p(mediaShape("other"), peak, "footprint"), false],
    ["not a footprint", p(shape, peak, "vmhwm"), false],
    ["nothing measured", p(shape, 0, "footprint"), false]
  ] as const) {
    const got = raiseToObserved(estimate, [row], shape)
    expect([name, got.unifiedBytes > estimate.unifiedBytes]).toEqual([name, raises])
  }
})

test("TestPeaksAreForThisFile", async () => {
  const { s, store } = await newMissingImageService(host(60 * GIB))
  const { target, spec } = await imageTarget(s)
  const estimate = await demand(s, target)
  await Effect.runPromise(
    store.recordObservedPeak({
      modelId: spec.modelId,
      artifactSha256: "0".repeat(64),
      launchShape: mediaShape(SD_BACKEND),
      peakBytes: 50 * GIB,
      method: "footprint"
    })
  )
  expect(await demand(s, target)).toEqual(estimate)
  await observe(store, spec, mediaShape(SD_BACKEND), 50 * GIB)
  expect((await demand(s, { ...target, imported: true })).confidence).not.toBe("observed")
}, 30_000)

test("TestAFailedPeakReadKeepsTheEstimateAndSaysSo", async () => {
  const { s, store } = await newMissingImageService(host(60 * GIB))
  const { target, spec } = await imageTarget(s)
  const estimate = await demand(s, target)
  await observe(store, spec, mediaShape(SD_BACKEND), 50 * GIB)
  await Effect.runPromise(store.close)
  const logs = capture()
  const got = await Effect.runPromise(s.demand(target).pipe(Effect.provide(logs.layer)))
  expect(got).toEqual(estimate)
  expect(logs.events("memory.observed-read-failed").length).toBe(1)
}, 30_000)

test("TestTheFitFigureOfAMediaModelIsWhatAdmissionUses", async () => {
  const { s } = await newMissingImageService(host(60 * GIB))
  const { spec } = await imageTarget(s)
  const before = fitFor(spec, 64, undefined, [], [])
  const small = 1 << 20
  const large = before.referenceBytes * 2
  const peak = (shape: string, b: number): ObservedPeak => ({
    modelId: "",
    artifactSha256: "",
    launchShape: shape,
    peakBytes: b,
    method: "footprint"
  })
  expect(fitFor(spec, 64, undefined, [peak("default", small)], []).demandBytes).toBe(before.referenceBytes)
  const got = fitFor(spec, 64, undefined, [peak(mediaShape(SD_BACKEND), small), peak("default", large)], [])
  expect([got.demandBytes, got.source]).toEqual([large, "observed"])
}, 30_000)

// ---- admission_events_test.go (services)

test("TestSwitchPreflightRejectedEvent", async () => {
  const h = new StepHost(30)
  const logs = capture()
  const { s } = await newLoggedService(h, {}, logs.layer)
  ;(await run(s.acquire("a"))).release()
  h.avail = 10 * GIB // with a's credit, still under 1.25 x reserve
  expect(isAdmission(await tryAcquire(s, "b"))).toBe(true)
  expect(s.running()).toBe("a")
  const got = logs.events("runtime.memory-admission-rejected")
  expect(got.length).toBe(1)
  const e = got[0]!
  expect([e.ann["component"], e.ann["runtime"]]).toEqual(["whisper-server", "stt"])
  checkRejected(e, "memory-pressure", { stage: "switch-preflight", from_model: "a", to_model: "b" })
  // The preflight credits the running model: measured = sample + a.
  expect(e.attrs["measured_available_bytes"]).toBe(10 * GIB + GIB + 4)
  expect(e.attrs["pool"]).toBe("system")
  expect(e.attrs["safety_state"]).toBe("healthy")
  expect(e.attrs["demand_confidence"]).toBe("estimated")
}, 30_000)

test("TestPostStopRollback", async () => {
  const h = new StepHost(30)
  const logs = capture()
  const { s, cfg } = await newLoggedService(h, { hooks: { settleMs: 300, settleStepMs: 20 } }, logs.layer)
  ;(await run(s.acquire("a"))).release()
  // Passes the preflight only with a's credit; the host never shows it.
  h.avail = 11 * GIB + GIB / 2
  expect(isAdmission(await tryAcquire(s, "b"))).toBe(true)
  expect(cfg.active["stt"]).toBe("a")
  h.avail = 30 * GIB // memory returns: the restored model reloads
  for (const deadline = Date.now() + 5000; s.running() !== "a"; await sleep(20)) {
    if (Date.now() > deadline) throw new Error(`restored model not reloaded (running ${s.running()})`)
  }
  const got = logs.events("runtime.memory-admission-rejected", "model.switch-rolled-back")
  expect(got.map((e) => e.ann["event"])).toEqual(["runtime.memory-admission-rejected", "model.switch-rolled-back"])
  checkRejected(got[0]!, "memory-pressure", { stage: "post-stop", from_model: "a", to_model: "b" })
  expect(got[0]!.attrs["measured_available_bytes"]).toBe(11 * GIB + GIB / 2) // the post-stop sample is uncredited
  const rb = got[1]!
  expect(rb.ann["component"]).toBe("whisper-server")
  expect([rb.attrs["from_model"], rb.attrs["to_model"], rb.attrs["reload"]]).toEqual(["a", "b", true])
}, 30_000)

test("TestStartRejectedEvent", async () => {
  const logs = capture()
  const { s } = await newLoggedService(new StepHost(10), {}, logs.layer)
  expect(isAdmission(await tryAcquire(s, "a"))).toBe(true)
  const got = logs.events("runtime.memory-admission-rejected")
  expect(got.length).toBe(1)
  checkRejected(got[0]!, "memory-pressure", {})
}, 30_000)

// close_cancels_test.go TestCloseEndsARestoredModelsReload.
test("TestCloseEndsARestoredModelsReload", async () => {
  const h = new StepHost(30)
  const logs = capture()
  const { s } = await newLoggedService(h, { hooks: { settleMs: 400, settleStepMs: 20 } }, logs.layer)
  ;(await run(s.acquire("a"))).release()
  h.avail = 11 * GIB + GIB / 2 // the switch is rolled back, and memory stays short
  expect(isAdmission(await tryAcquire(s, "b"))).toBe(true)
  await Effect.runPromise(s.close().pipe(Effect.provide(logs.layer))) // the reload of "a" is now waiting for memory
  const closedAt = logs.records.length
  await sleep(1200)
  expect(logs.records.slice(closedAt).map((r) => r.message)).toEqual([])
}, 30_000)
