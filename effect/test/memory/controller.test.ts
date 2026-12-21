// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/memory: controller_test.go, admission_boundary_test.go, admission_sweep_test.go,
 * sampler_race_test.go and nvidia_stamp_test.go.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { AdmissionError } from "../../src/memory/admission.ts"
import { Controller, RECOVERY_SAMPLES, reserveBytes, WARNING_RESERVE_MULTIPLIER } from "../../src/memory/controller.ts"
import { type Demand, GIB } from "../../src/memory/estimate.ts"
import type { HostProvider, Snapshot } from "../../src/memory/host.ts"
import { nvidiaPresent } from "../../src/memory/specs.ts"
import {
  controllerOf,
  demand,
  failure,
  FakeHost,
  measured,
  newTestController,
  reason,
  RESERVE,
  run,
  unsampled
} from "./memorytest.ts"

const reserveOk = (c: Controller, id: string, d: Demand) => run(c.reserve(id, d))

describe("admission", () => {
  test("reserves, then refuses what pending reservations leave no room for (TestReserveAdmitsAndRejects)", async () => {
    const { c } = await newTestController(30)
    await reserveOk(c, "a", demand(10))
    // "a" is pending (not in the sample yet): 30 - 10 - 15 < 9.6.
    expect(await reason(c.reserve("b", demand(15)))).toBe("system-memory")
    expect(await reason(c.reserve("a", demand(1)))).toBe('runtime "a" already has a memory reservation')
  })

  test("a demand past the working set can never fit (TestPermanentShortfall)", async () => {
    const { c } = await newTestController(60)
    const err = await failure(c.reserve("x", demand(55)))
    expect(err instanceof AdmissionError && [err.permanent, err.poolId]).toEqual([true, "gpu-working-set"])
    expect(err?.message).toBe("model needs 55.0 GiB but gpu-working-set can hold at most 52.0 GiB")
  })

  test("the working-set cap applies to the sum of loaded runtimes (TestGPUWorkingSetSum)", async () => {
    const { c } = await newTestController(60)
    const r = await reserveOk(c, "a", demand(30))
    r.materialize(1)
    expect(await reason(c.reserve("b", demand(25)))).toBe("accelerator-memory")
  })

  test("a releasing runtime is credited min(projection, footprint) (TestSwitchPreflightCreditCappedAtFootprint)", async () => {
    const { h } = await newTestController(30)
    const measure: { fn: ((pid: number) => number | undefined) | undefined } = { fn: undefined }
    const c = await run(Controller.make(measured(h, measure), RESERVE, false))
    const r = await reserveOk(c, "llm", demand(10))
    r.materialize(4242)
    h.avail = Math.trunc(20 * GIB) // the resident model now shows in the sample
    const next = demand(20.5) // needs 20.5 + 9.6 reserve = 30.1 GiB
    // Projection credit (10) admits 19.9.
    expect(await reason(c.checkAdmission(demand(19.9), ["llm"]))).toBe("")
    // Footprint 7 GiB caps the credit: 20 + 7 - 19.9 < 9.6.
    const sampled: Array<number> = []
    measure.fn = (pid) => {
      sampled.push(pid)
      return 7 * GIB
    }
    expect(await reason(c.checkAdmission(demand(19.9), ["llm"]))).toBe("system-memory")
    expect(sampled).toEqual([4242])
    // Credit never exceeds the projection even if the footprint is larger.
    measure.fn = () => 40 * GIB
    expect(await reason(c.checkAdmission(next, ["llm"]))).toBe("system-memory")
    // Sampler failure falls back to the projection.
    measure.fn = () => undefined
    expect(await reason(c.checkAdmission(demand(19.9), ["llm"]))).toBe("")
  })

  test("an unavailable measurement refuses (TestUnavailableMeasurementRejects)", async () => {
    const { c } = await newTestController(-1)
    expect(await reason(c.reserve("a", demand(1)))).toBe("measurement-unavailable")
  })

  test("hysteresis (TestHysteresis)", async () => {
    const { c, h } = await newTestController(5) // below the 9.6 reserve: critical
    expect((await run(c.poll())).action).toBe("emergency-stop")
    h.avail = 40 * GIB
    for (let i = 0; i < RECOVERY_SAMPLES - 1; i++) {
      expect((await run(c.poll())).action).toBe("emergency-stop") // not recovered early
      expect(await reason(c.reserve("x", demand(1)))).toBe("memory-pressure")
    }
    expect(await run(c.poll())).toEqual({ state: "healthy", normalSamples: 0, action: "allow" })
  })

  test("a sample older than a runtime still counts it pending (TestResidentCountsOnlyInLaterSamples)", async () => {
    const { h } = await newTestController(30)
    let during: (() => void) | undefined
    const hold: HostProvider = {
      topology: () => h.topology(),
      snapshot: Effect.suspend(() => {
        const f = during
        during = undefined
        f?.()
        return h.snapshot
      })
    }
    const c = controllerOf(unsampled(hold))
    const r = await reserveOk(c, "a", demand(10))
    during = () => r.materialize(1)
    expect(await reason(c.checkAdmission(demand(12)))).toBe("system-memory")
    expect(await reason(c.checkAdmission(demand(12)))).toBe("") // a later sample
  })

  test("settling says memory recovered while admission still refuses (TestSettlingMatchesRefusals)", async () => {
    const { c, h } = await newTestController(30)
    expect(c.settling()).toBe(false)
    h.avail = Math.trunc(1 * GIB)
    await run(c.poll())
    expect([c.pressureState() === "healthy", c.settling()]).toEqual([false, false])
    h.avail = Math.trunc(48 * GIB)
    const refused = async () => (await reason(c.checkAdmission(demand(1)))) === "memory-pressure"
    for (let i = 0; i < RECOVERY_SAMPLES - 1; i++) {
      await run(c.poll())
      expect(c.settling()).toBe(true)
      expect(await refused()).toBe(true)
    }
    await run(c.poll())
    expect([c.settling(), c.pressureState()]).toEqual([false, "healthy"])
    expect(await refused()).toBe(false)
  })

  test("bypass admits anything", async () => {
    const h = new FakeHost({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 52 * GIB }, -1)
    const c = controllerOf(h, RESERVE, true)
    expect(await reason(c.reserve("a", demand(500)))).toBe("")
    expect(await reason(c.checkAdmission(demand(500)))).toBe("")
    expect((await run(c.preview(demand(500)))).err).toBeUndefined()
    expect(await run(c.poll())).toEqual({ state: "healthy", normalSamples: 0, action: "allow" })
  })
})

describe("the ledger", () => {
  test("headroom, reserved, runtimes and preview", async () => {
    const h = new FakeHost({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 52 * GIB }, 40 * GIB)
    const c = controllerOf(measured(h, { fn: (pid) => (pid === 7 ? 3 * GIB : undefined) }), RESERVE)
    const reserve = reserveBytes(RESERVE, 64 * GIB)
    expect(c.reserveBytes()).toBe(reserve)
    const a = await reserveOk(c, "a", demand(4))
    const b = await reserveOk(c, "b", demand(2))
    a.materialize(7)
    expect(await run(c.headroom())).toBe(40 * GIB - 2 * GIB - reserve)
    expect(await run(c.headroom(["a"]))).toBe(40 * GIB + 4 * GIB - 2 * GIB - reserve)
    expect([...c.reserved()]).toEqual([
      ["a", 4 * GIB],
      ["b", 2 * GIB]
    ])
    expect(await run(c.runtimes())).toEqual([
      { runtime: "a", plannedBytes: 4 * GIB, measuredBytes: 3 * GIB },
      { runtime: "b", plannedBytes: 2 * GIB, measuredBytes: -1 }
    ])
    const p = await run(c.preview(demand(1), ["a"]))
    expect(p).toEqual({
      requestedBytes: GIB,
      reserveBytes: reserve,
      availableBytes: 40 * GIB + 3 * GIB - 2 * GIB,
      poolId: "system",
      err: undefined
    })
    // A GPU refusal reports its own pool and figures.
    const gpu = await run(c.preview(demand(60)))
    expect([gpu.poolId, gpu.requestedBytes, gpu.availableBytes, gpu.err?.permanent]).toEqual([
      "gpu-working-set",
      60 * GIB,
      52 * GIB,
      true
    ])
    b.release()
    a.release()
    a.release()
    expect(c.reserved().size).toBe(0)
    h.avail = -1
    expect(await run(c.headroom())).toBe(-1)
  })

  test("display reads share one sample a second", async () => {
    let samples = 0
    const host: HostProvider = {
      topology: () => ({ unified: false, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 0 }),
      snapshot: Effect.sync((): Snapshot => {
        samples++
        return { available: 30 * GIB, pressure: "normal" }
      })
    }
    const c = controllerOf(host)
    await run(Effect.all([c.snapshot(), c.snapshot(), c.runtimes(), c.preview(demand(1))], { concurrency: 4 }))
    expect(samples).toBe(1)
    await run(c.checkAdmission(demand(1)))
    expect(samples).toBe(2) // admission reads its own
  })

  test("a host-only pool counts host bytes", async () => {
    const h = new FakeHost({ unified: false, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 0 }, 30 * GIB)
    const c = controllerOf(h)
    expect(c.projected({ unifiedBytes: 1, hostBytes: 2, acceleratorBytes: 3, confidence: "" })).toBe(2)
    const err = await failure(
      c.checkAdmission({ unifiedBytes: 0, hostBytes: 60 * GIB, acceleratorBytes: 0, confidence: "derived" })
    )
    expect(err instanceof AdmissionError && [err.reason, err.permanent, err.capacityBytes]).toEqual([
      "system-memory",
      true,
      64 * GIB
    ])
  })
})

/**
 * The three ways admission is asked: a real load's reservation, a switch's preflight, and the
 * preview a page decides from. They answer the same at any figure.
 */
const admissionRoutes = async (total: number, avail: number, model: number) => {
  const fresh = () =>
    controllerOf(
      unsampled(new FakeHost({ unified: true, systemCapacity: total, gpuWorkingSetBytes: (total * 3) / 4 }, avail))
    )
  const d: Demand = { unifiedBytes: model, hostBytes: 0, acceleratorBytes: model, confidence: "measured" }
  const reserve = await failure(fresh().reserve("m", d))
  const check = await failure(fresh().checkAdmission(d))
  const preview = (await run(fresh().preview(d))).err
  return { Reserve: reserve, CheckAdmission: check, Preview: preview }
}

describe("admission at the exact boundary (TestAdmissionAtTheExactBoundary)", () => {
  test.each([
    ["model and reserve decide", 80 * GIB, 10 * GIB, false],
    ["the pressure floor decides, a whole number", 80 * GIB, GIB, true],
    ["the pressure floor decides, a fraction", 64 * GIB, GIB, true],
    ["both decide: model and reserve are exactly the floor", 80 * GIB, -1, true]
  ])("%s", async (_name, total, modelIn, floorDecides) => {
    const r = reserveBytes(RESERVE, total)
    const floor = Math.trunc((5 * r + 3) / 4) // ceil(1.25 x r), in whole bytes
    expect(r % 4 === 0).toBe(total === 80 * GIB)
    const model = modelIn < 0 ? floor - r : modelIn
    const need = Math.max(floor, model + r)
    expect(need === floor).toBe(floorDecides)
    for (const [avail, fits] of [
      [need - 1, false],
      [need, true],
      [need + 1, true]
    ] as const) {
      for (const [name, err] of Object.entries(await admissionRoutes(total, avail, model))) {
        expect([name, avail, err === undefined]).toEqual([name, avail, fits])
      }
    }
  })
})

describe("the sweep (admission_sweep_test.go)", () => {
  const at = async (avail: number) => {
    const { c, h } = await newTestController(0)
    h.avail = avail
    return c
  }

  test("admission flips once at the boundary for each size (TestAdmissionFlipsOnceAtTheBoundaryForEachSize)", async () => {
    const c0 = await at(0)
    const reserve = reserveBytes(RESERVE, 64 * GIB)
    const boundaryOf = (d: Demand) =>
      Math.max(c0.projected(d) + reserve, Math.ceil(reserve * WARNING_RESERVE_MULTIPLIER))
    const boundaries: Record<string, number> = {}
    for (const [name, d] of [
      ["small", demand(1)],
      ["large", demand(12)]
    ] as const) {
      const boundary = boundaryOf(d)
      boundaries[name] = boundary
      let admittedBefore = false
      let flips = 0
      for (let avail = 0; avail <= 64 * GIB; avail += GIB / 4) {
        const r = await reason((await at(avail)).checkAdmission(d))
        const admitted = r === ""
        if (admitted !== admittedBefore) {
          flips++
          admittedBefore = admitted
        }
        expect([name, avail, admitted]).toEqual([name, avail, avail >= boundary])
      }
      expect([name, flips]).toEqual([name, 1])
      expect(await reason((await at(boundary)).checkAdmission(d))).toBe("")
      expect(await reason((await at(boundary - 1)).checkAdmission(d))).not.toBe("")
    }
    expect(boundaries["large"]!).toBeGreaterThan(boundaries["small"]!)
  })

  test("small models flip at the same floor (TestSmallModelsFlipAtTheSameFloor)", async () => {
    const TENTH = Math.trunc(GIB / 10) // Go int64 division
    const flip = async (gb: number) => {
      for (let avail = 0; avail <= 64 * GIB; avail += TENTH) {
        if ((await reason((await at(avail)).checkAdmission(demand(gb)))) === "") return avail
      }
      throw new Error(`${gb} GiB never admitted`)
    }
    const floor = await flip(1)
    for (const gb of [0.5, 2]) expect(await flip(gb)).toBe(floor)
    expect(floor).toBeGreaterThanOrEqual(12 * GIB)
    expect(floor).toBeLessThanOrEqual(12 * GIB + TENTH)
    const large = await flip(12)
    expect(large).toBeGreaterThanOrEqual(Math.trunc(Math.trunc((216 * GIB) / 10)))
    expect(large).toBeLessThanOrEqual((216 * GIB) / 10 + TENTH)
    const more = (await flip(13)) - large
    expect(more).toBeGreaterThanOrEqual(GIB - TENTH)
    expect(more).toBeLessThanOrEqual(GIB + TENTH)
  })
})

test("the sampler is fixed at construction, from the host (TestTheSamplerIsFixedAtConstruction)", async () => {
  const { h } = await newTestController(60)
  let sampled = 0
  const c = await run(
    Controller.make(
      measured(h, {
        fn: (pid) => {
          sampled = pid
          return GIB
        }
      }),
      RESERVE,
      false
    )
  )
  const r = await reserveOk(c, "llm", demand(10))
  r.materialize(4242)
  const loop = Effect.forEach(Array.from({ length: 200 }), () => Effect.ignore(c.checkAdmission(demand(1), ["llm"])))
  await run(Effect.all([loop, loop], { concurrency: 2 }))
  expect(sampled).toBe(4242)
  // A host that doesn't measure its processes is measured with footprint (macOS only).
  const plain = await run(Controller.make(h, RESERVE, false))
  const own = await reserveOk(plain, "self", demand(1))
  own.materialize(process.pid)
  const [row] = await run(plain.runtimes())
  if (process.platform === "darwin") expect(row!.measuredBytes).toBeGreaterThan(0)
  else expect(row!.measuredBytes).toBe(-1)
})

test("a refusal carries its host's NVIDIA answer (TestARefusalCarriesItsHostsNVIDIAAnswer)", async () => {
  const { h } = await newTestController(10)
  const refusal = async (host: HostProvider) => {
    const c = await run(Controller.make(host, RESERVE, false))
    const err = await failure(c.checkAdmission(demand(100)))
    if (!(err instanceof AdmissionError)) throw new Error("not refused")
    return err
  }
  const nvidiaHost: HostProvider = { topology: () => h.topology(), snapshot: h.snapshot, nvidiaPresent: () => true }
  expect((await refusal(nvidiaHost)).nvidiaPresent).toBe(true)
  expect((await refusal(h)).nvidiaPresent).toBe(await run(nvidiaPresent))
  const json = JSON.stringify(new AdmissionError({ ...(await refusal(nvidiaHost)), reason: "system-memory" }))
  expect(json.toLowerCase()).not.toContain("nvidia")
})
