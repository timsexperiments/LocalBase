// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { AdmissionError, admissionAttributes } from "../../src/memory/admission.ts"
import { Controller, RECOVERY_SAMPLES } from "../../src/memory/controller.ts"
import { reserveBytes } from "../../src/memory/machine.ts"
import { type Demand, GIB } from "../../src/memory/estimate.ts"
import type { HostProvider } from "../../src/memory/host.ts"
import { nvidiaGpu } from "./gpus.ts"
import { failureOf, run } from "../effects.ts"
import { controllerOf, demand, FakeHost, measured, RESERVE, unified } from "./memorytest.ts"

/** The refusal's reason, or "" when admitted. */
const reason = async (admission: Effect.Effect<unknown, Error>) => {
  const refused = await failureOf(admission)
  return refused === undefined ? "" : refused instanceof AdmissionError ? refused.reason : refused.message
}

const load = async (c: Controller, id: string, gib: number, pid = 4242) => {
  const reservation = await run(c.reserve(id, demand(gib)))
  reservation.materialize(pid)
  return reservation
}

test("a runtime still starting counts against the next, and has one reservation", async () => {
  const { c } = unified(30)
  await run(c.reserve("a", demand(10)))
  expect(await reason(c.reserve("b", demand(15)))).toBe("system-memory")
  expect(await reason(c.reserve("a", demand(1)))).toBe('runtime "a" already has a memory reservation')
})

test("a demand past the working set can never fit", async () => {
  const refused = await failureOf(unified(60).c.reserve("x", demand(55)))
  expect(refused).toMatchObject({ permanent: true, poolId: "gpu-working-set" })
  expect(refused!.message).toBe("model needs 55.0 GiB but gpu-working-set can hold at most 52.0 GiB")
})

test("a runtime about to stop is credited its footprint, up to its projection", async () => {
  const { c, h, measure } = unified(30)
  await load(c, "llm", 10)
  h.avail = 20 * GIB
  const replacing = (gib: number) => reason(c.checkAdmission(demand(gib), ["llm"]))
  expect(await replacing(19.9)).toBe("")
  const sampled: Array<number> = []
  measure.fn = (pid) => (sampled.push(pid), 7 * GIB)
  expect(await replacing(19.9)).toBe("system-memory")
  expect(sampled).toEqual([4242])
  measure.fn = () => 40 * GIB
  expect(await replacing(20.5)).toBe("system-memory")
})

test("recovery from critical takes several normal samples, refusing until the last", async () => {
  const { c, h } = unified(5)
  expect((await run(c.poll())).action).toBe("emergency-stop")
  expect(c.settling()).toBe(false)
  h.avail = 48 * GIB
  for (let sample = 1; sample < RECOVERY_SAMPLES; sample++) {
    expect((await run(c.poll())).action).toBe("emergency-stop")
    expect(c.settling()).toBe(true)
    expect(await reason(c.checkAdmission(demand(1)))).toBe("memory-pressure")
  }
  expect(await run(c.poll())).toEqual({ state: "healthy", normalSamples: 0, action: "allow" })
  expect([c.settling(), c.pressureState()]).toEqual([false, "healthy"])
  expect(await reason(c.checkAdmission(demand(1)))).toBe("")
})

test("a sample taken before a runtime was ready still counts it as starting", async () => {
  const { h } = unified(30)
  let duringSample = () => {}
  const c = controllerOf({
    topology: h.topology,
    snapshot: Effect.suspend(() => {
      duringSample()
      return h.snapshot
    })
  })
  const starting = await run(c.reserve("a", demand(10)))
  duringSample = () => {
    duringSample = () => {}
    starting.materialize(1)
  }
  expect(await reason(c.checkAdmission(demand(12)))).toBe("system-memory")
  expect(await reason(c.checkAdmission(demand(12)))).toBe("")
})

describe("where the system reports its own pressure", () => {
  const mac = (availableGiB: number, pressure = "normal") => {
    const { h } = unified(availableGiB)
    const snapshot = Effect.sync(() => ({ available: h.avail, pressure }))
    return controllerOf({ topology: h.topology, snapshot, reportsPressure: true })
  }

  test.each([
    ["the reserve in use", 5, "normal", "healthy"],
    ["a warning with the reserve free", 20, "constrained", "healthy"],
    ["a warning with the reserve in use", 5, "constrained", "constrained"],
    ["almost none free", 2, "normal", "constrained"],
    ["none to spare", 1.5, "normal", "critical"],
    ["a critical reading", 20, "critical", "critical"]
  ])("%s", async (_, available, pressure, want) => {
    expect((await run(mac(available, pressure).poll())).state).toBe(want)
  })

  const tight = (gib: number): Demand => ({ ...demand(gib), tight: true })

  test("only a tight load takes from the reserve, down to a third of it", async () => {
    const c = mac(20)
    const refused = await failureOf(c.checkAdmission(demand(16)))
    expect(refused).toMatchObject({ reason: "system-memory", permanent: false })
    expect(await reason(c.checkAdmission(tight(17)))).toBe("system-memory")
    expect(c.tight()).toBe(false)
    const reservation = await run(c.reserve("a", tight(16)))
    expect(c.tight()).toBe(true)
    reservation.release()
    expect(c.tight()).toBe(false)
  })

  test("a tight load leaves room for what a loaded model was admitted for and doesn't hold yet", async () => {
    const { h, measure } = unified(30)
    const host = { ...measured(h, measure), topology: () => h.topology(), reportsPressure: true }
    const c = controllerOf(host)
    const chat = await run(c.reserve("llm", demand(12)))
    chat.materialize(1)
    h.avail = 20 * GIB
    measure.fn = () => 10 * GIB
    expect(await reason(c.checkAdmission(tight(16)))).toBe("system-memory")
    expect(await reason(c.checkAdmission(tight(14)))).toBe("")
    measure.fn = undefined
    expect(await reason(c.checkAdmission(tight(16)))).toBe("system-memory")
    expect(await reason(c.checkAdmission(tight(14)))).toBe("")
  })

  test("a loaded model that was never measured may still need all it was admitted for", async () => {
    const { h, measure } = unified(30)
    const c = controllerOf({ ...measured(h, measure), topology: () => h.topology(), reportsPressure: true })
    await load(c, "llm", 12)
    expect(await reason(c.checkAdmission(tight(15)))).toBe("system-memory")
    expect(await reason(c.checkAdmission(tight(14)))).toBe("")
  })

  test.each([
    ["a large image model", 15, 3, 5, 6],
    ["a chat model's prompt cache", 6, 4, 12, 13],
    ["one never measured", 15, undefined, 2, 3]
  ])("a load leaves room for a loaded model to grow: %s", async (_, planned, held, fits, refused) => {
    const { h, measure } = unified(30, { systemCapacity: 32 * GIB })
    const c = controllerOf({ ...measured(h, measure), topology: () => h.topology(), reportsPressure: true })
    await load(c, "image", planned)
    measure.fn = () => held && held * GIB
    h.avail = 20 * GIB
    expect(await reason(c.checkAdmission(demand(refused)))).toBe("system-memory")
    expect(await reason(c.reserve("llm", demand(fits)))).toBe("")
    h.avail -= (fits + planned - (held ?? 0)) * GIB
    expect((await run(c.poll())).state).toBe("healthy")
  })

  test("the loaded models are measured at the same time", async () => {
    const { h } = unified(60)
    let running = 0
    let most = 0
    const footprint = () =>
      Effect.gen(function* () {
        most = Math.max(most, ++running)
        yield* Effect.sleep(1)
        running--
        return GIB
      })
    const c = controllerOf({ ...measured(h, { fn: undefined }), footprint, reportsPressure: true })
    for (const id of ["llm", "image", "tts"]) await load(c, id, 1)
    most = 0
    expect(await reason(c.checkAdmission(demand(1)))).toBe("")
    expect(most).toBe(3)
  })

  test.each([
    [2, "normal", "healthy"],
    [1.2, "normal", "constrained"],
    [0.9, "normal", "critical"],
    [0.9, "unknown", "critical"]
  ])("a 3 GiB reserve still stops models at 1 GiB: %d free, %s", async (available, pressure, want) => {
    const { h } = unified(available)
    const snapshot = Effect.succeed({ available: h.avail, pressure })
    const host = { topology: h.topology, snapshot, reportsPressure: true }
    const c = controllerOf(host, { percent: 1, minimumGB: 3 })
    expect((await run(c.poll())).state).toBe(want)
  })

  test("a tight load is refused while the system warns", async () => {
    expect(await reason(mac(20, "constrained").checkAdmission(tight(16)))).toBe("memory-pressure")
    expect(await reason(mac(20, "constrained").checkAdmission(demand(5)))).toBe("")
  })
})

test("bypass admits anything", async () => {
  const c = controllerOf(unified(-1).h, RESERVE, true)
  expect(await reason(c.reserve("a", demand(500)))).toBe("")
  expect(await reason(c.checkAdmission(demand(500)))).toBe("")
  expect((await run(c.preview(demand(500)))).err).toBeUndefined()
  expect((await run(c.poll())).action).toBe("allow")
})

test("headroom, reservations, runtimes and previews", async () => {
  const { c, h, measure } = unified(40)
  measure.fn = (pid) => (pid === 7 ? 3 * GIB : undefined)
  const reserve = reserveBytes(RESERVE, 64 * GIB)
  const ready = await load(c, "a", 4, 7)
  const starting = await run(c.reserve("b", demand(2)))
  expect(await run(c.headroom())).toBe((40 - 2) * GIB - reserve)
  expect(await run(c.headroom(["a"]))).toBe((40 + 4 - 2) * GIB - reserve)
  expect(Object.fromEntries(c.reserved())).toEqual({ a: 4 * GIB, b: 2 * GIB })
  expect(await run(c.runtimes())).toEqual([
    { runtime: "a", plannedBytes: 4 * GIB, measuredBytes: 3 * GIB },
    { runtime: "b", plannedBytes: 2 * GIB, measuredBytes: -1 }
  ])
  expect(await run(c.preview(demand(1), ["a"]))).toEqual({
    ...{ requestedBytes: GIB, reserveBytes: reserve, availableBytes: (40 + 3 - 2) * GIB, poolId: "system" },
    err: undefined
  })
  expect(await run(c.preview(demand(60)))).toMatchObject({
    ...{ requestedBytes: 60 * GIB, availableBytes: 52 * GIB, poolId: "gpu-working-set" },
    err: { permanent: true }
  })
  for (const reservation of [starting, ready, ready]) reservation.release()
  expect(c.reserved().size).toBe(0)
  h.avail = -1
  expect(await run(c.headroom())).toBe(-1)
})

test("what is only shown shares one sample a second; admission takes its own", async () => {
  const { h } = unified(30)
  let samples = 0
  const snapshot = Effect.suspend(() => (samples++, h.snapshot))
  const c = controllerOf({ topology: h.topology, snapshot })
  await run(Effect.all([c.snapshot(), c.snapshot(), c.runtimes(), c.preview(demand(1))], { concurrency: 4 }))
  expect(samples).toBe(1)
  await run(c.checkAdmission(demand(1)))
  expect(samples).toBe(2)
})

test("without unified memory only host bytes count", async () => {
  const { c } = unified(30, { unified: false, gpuWorkingSetBytes: 0 })
  const hostOnly = { unifiedBytes: 1, hostBytes: 60 * GIB, acceleratorBytes: 2, confidence: "derived" }
  expect(c.projected(hostOnly)).toBe(60 * GIB)
  const refused = await failureOf(c.checkAdmission(hostOnly))
  expect(refused).toMatchObject({ reason: "system-memory", permanent: true, capacityBytes: 64 * GIB })
})

const reserveOf = (capacity: number) => reserveBytes(RESERVE, capacity)
/** 1.25 times the reserve in whole bytes: below it memory is constrained, whatever the model needs. */
const pressureFloor = (capacity: number) => Math.trunc((5 * reserveOf(capacity) + 3) / 4)

test.each([
  ["model and reserve", 80 * GIB, 10 * GIB, 10 * GIB + reserveOf(80 * GIB)],
  ["the pressure floor, a whole number", 80 * GIB, GIB, pressureFloor(80 * GIB)],
  ["the pressure floor, a fraction", 64 * GIB, GIB, pressureFloor(64 * GIB)],
  ["both", 80 * GIB, pressureFloor(80 * GIB) - reserveOf(80 * GIB), pressureFloor(80 * GIB)]
])("a load, a switch and a preview are admitted at the same byte: %s", async (_, capacity, model, boundary) => {
  const needs: Demand = { unifiedBytes: model, hostBytes: 0, acceleratorBytes: model, confidence: "measured" }
  for (const available of [boundary - 1, boundary, boundary + 1]) {
    const topology = { unified: true, systemCapacity: capacity, gpuWorkingSetBytes: (capacity * 3) / 4 }
    const c = controllerOf(new FakeHost(topology, available))
    const refusals = [
      (await run(c.preview(needs))).err,
      await failureOf(c.checkAdmission(needs)),
      await failureOf(c.reserve("m", needs))
    ]
    expect(refusals.map((refusal) => refusal === undefined)).toEqual(Array(3).fill(available >= boundary))
  }
})

test("a host that does not measure its processes has them measured, and says whether it has an NVIDIA GPU", async () => {
  const { h } = unified(10)
  const c = await run(Controller.make(h, RESERVE, true))
  await load(c, "self", 1, process.pid)
  const [row] = await run(c.runtimes())
  expect(row!.measuredBytes > 0).toBe(process.platform === "darwin")

  const refusal = async (host: HostProvider) =>
    failureOf((await run(Controller.make(host, RESERVE, false))).checkAdmission(demand(100)))
  expect(await refusal({ ...h, gpus: Effect.succeed([]) })).toMatchObject({ nvidiaPresent: false })
  const beside = await refusal({ ...h, gpus: Effect.succeed([nvidiaGpu(0)]) })
  expect(beside).toMatchObject({ nvidiaPresent: true })
  expect(JSON.stringify(beside).toLowerCase()).not.toContain("nvidia")
})

/** What a refusal reports besides the time and age of its sample, bytes in GiB. */
const FIELDS = [
  ...["reason", "pool", "measured_available_bytes", "reserve_bytes", "pending_bytes", "requested_bytes"],
  ...["effective_available_bytes", "measured_pressure", "safety_state", "recovery_samples", "demand_confidence"]
]

const figures = (refused: unknown) => {
  const attributes = new Map<string, unknown>(admissionAttributes(refused as AdmissionError))
  expect(new Set(attributes.keys())).toEqual(new Set([...FIELDS, "sample_captured_at_ms", "sample_age_ms"]))
  const inGiB = (value: unknown) => (typeof value === "number" && value >= GIB / 10 ? +(value / GIB).toFixed(3) : value)
  return FIELDS.map((field) => inGiB(attributes.get(field))).join(" ")
}

type Before = (c: Controller, h: FakeHost) => Promise<unknown>
const nothing: Before = async () => {}
const recovering: Before = async (c, h) => {
  h.avail = 5 * GIB
  await run(c.poll())
  h.avail = 40 * GIB
  await run(c.poll())
}

test.each<[string, number, Before, number, Array<string>, string]>([
  [
    "one starting",
    30,
    (c) => run(c.reserve("llm", demand(8))),
    14,
    [],
    "system-memory system 30 9.6 8 14 22 normal healthy 0"
  ],
  [
    "one stopping",
    20,
    (c) => load(c, "image", 6),
    17,
    ["image"],
    "system-memory system 26 9.6 0 17 26 normal healthy 0"
  ],
  ["little memory", 11, nothing, 1, [], "memory-pressure system 11 9.6 0 1 11 normal healthy 0"],
  ["recovering", 40, recovering, 1, [], "memory-pressure system 40 9.6 0 1 40 normal critical 1"],
  [
    "nothing measured",
    -1,
    nothing,
    2,
    [],
    "measurement-unavailable system unavailable 9.6 0 2 unavailable unknown healthy 0"
  ],
  [
    "a full GPU",
    60,
    (c) => load(c, "llm", 30),
    25,
    [],
    "accelerator-memory gpu-working-set unavailable unavailable unavailable 25 unavailable unknown healthy 0"
  ]
])("a refusal reports its figures: %s", async (_, available, before, needs, releasing, want) => {
  const { c, h } = unified(available)
  await before(c, h)
  expect(figures(await failureOf(c.checkAdmission(demand(needs), releasing)))).toBe(`${want} measured`)
})
