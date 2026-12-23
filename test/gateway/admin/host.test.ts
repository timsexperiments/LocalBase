// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What the machine is doing, what a model would meet, and whether there is an update. */
import { describe, expect, test } from "bun:test"
import { GIB } from "../../../src/memory/estimate.ts"
import { Checker } from "../../../src/upgrade/check.ts"
import { run } from "../../effects.ts"
import { controllerOf, demand, FakeHost, measured } from "../../memory/memorytest.ts"
import { CHAT_MODEL, type Gateway, newGateway, waitFor } from "../gatewaytest.ts"
import { mediaGateway, SPEECH_MODEL } from "../server/media.ts"
import { ask, type Body, HOST, keyPrincipal, outcome, post } from "./admin.ts"

const NAME = "/_localbase/computer-name"
const UPDATE = "/_localbase/update"
const READER = keyPrincipal("reader", "models:read")

const host = async (g: Gateway) => (await ask(g, READER, "GET", "/_localbase/host")).json.host
const machine = (availableGiB: number, capacityGiB = 64) =>
  new FakeHost(
    { unified: true, systemCapacity: capacityGiB * GIB, gpuWorkingSetBytes: 0 },
    availableGiB < 0 ? -1 : availableGiB * GIB
  )

describe("memory", () => {
  test("is split between each runtime, measured or planned, and everything else", async () => {
    const memory = controllerOf(measured(machine(40), { fn: () => 3 * GIB }))
    const g = await newGateway({ memory })
    const llm = await run(memory.reserve("llm", demand(4)))
    llm.materialize(4242)
    const image = await run(memory.reserve("image", demand(2)))
    expect((await host(g)).memory).toEqual({
      total: { bytes: 64 * GIB, source: "system" },
      available: { bytes: 40 * GIB, source: "system" },
      localBase: {
        bytes: 5 * GIB,
        source: "mixed",
        runtimes: [
          {
            runtime: "image",
            modelId: null,
            bytes: 2 * GIB,
            source: "planned",
            plannedBytes: 2 * GIB,
            measuredBytes: null
          },
          {
            runtime: "llm",
            modelId: null,
            bytes: 3 * GIB,
            source: "measured",
            plannedBytes: 4 * GIB,
            measuredBytes: 3 * GIB
          }
        ]
      },
      other: { bytes: 19 * GIB, source: "derived" },
      pressure: "healthy"
    })
    image.release()
    llm.release()
  })

  test("is never less than nothing", async () => {
    const memory = controllerOf(machine(63))
    const image = await run(memory.reserve("image", demand(10)))
    expect((await host(await newGateway({ memory }))).memory.other.bytes).toBe(0)
    image.release()
  })

  test("that can't be read is null, not zero", async () => {
    const { memory } = await host(await newGateway({ memory: controllerOf(machine(-1, 0)) }))
    const unavailable = { bytes: null, source: "unavailable" }
    expect(memory).toMatchObject({ total: unavailable, available: unavailable, other: unavailable, pressure: null })
  })

  test("is settling while refusals for pressure can still happen after it recovered", async () => {
    const pressed = machine(60)
    const memory = controllerOf(pressed)
    const g = await newGateway({ memory })
    const after = async (availableGiB: number, polls = 1) => {
      pressed.avail = availableGiB * GIB
      for (let i = 0; i < polls; i++) await run(memory.poll())
      return (await host(g)).memory.settling
    }
    expect([await after(60), await after(1), await after(60), await after(60, 2)]).toEqual([
      undefined,
      undefined,
      true,
      undefined
    ])
  })
})

test("activity counts what each runtime is answering, and the runs", async () => {
  const g = await newGateway({ fake: true, noAuth: true })
  const idle = { inFlight: 0, queued: 0 }
  const none = { busy: false, image: idle, llm: idle, runs: { active: 0 }, stt: idle, tts: idle, video: idle }
  expect((await host(g)).activity).toEqual(none)
  const run = await g.post("/_localbase/runs/v1/chat/completions", {
    model: CHAT_MODEL,
    messages: [{ role: "user", content: "fake:slow 500" }]
  })
  const answering = { ...none, busy: true, llm: { inFlight: 1, queued: 0 }, runs: { active: 1 } }
  expect(await waitFor(5000, async () => Bun.deepEquals((await host(g)).activity, answering))).toBe(true)
  expect((await host(g)).memory.localBase.runtimes).toMatchObject([{ runtime: "llm", modelId: CHAT_MODEL }])
  await g.post(`/_localbase/runs/${run.json.id}/cancel`, "")
  expect(await waitFor(5000, async () => Bun.deepEquals((await host(g)).activity, none))).toBe(true)
})

test("the computer is called what its owner calls it, or else by its own name", async () => {
  const g = await newGateway({ hostname: () => "studio.local" })
  const name = async (of = g) => {
    const { name, nameSource } = await host(of)
    return [name, nameSource]
  }
  const put = async (body: Body, who = HOST) => outcome(await ask(g, who, "PUT", NAME, body))
  expect(await name()).toEqual(["studio", "system"])
  expect(await put({ name: "  Kitchen Mac  " })).toBe("200")
  expect(await name()).toEqual(["Kitchen Mac", "setting"])
  for (const bad of [{}, { name: "x".repeat(65) }, { name: "a\u0007b" }, "not json", { name: 5 }, []])
    expect([bad, await put(bad)]).toEqual([bad, "400 validation_failed"])
  expect(await put({ name: "é".repeat(64) })).toBe("200")
  expect(await put({ name: "" })).toBe("200")
  expect(await name()).toEqual(["studio", "system"])
  expect(await put({ name: "x" }, READER)).toBe("403 insufficient_permissions")
  const unnamed = () => {
    throw new Error("no name")
  }
  expect(await name(await newGateway({ hostname: unnamed }))).toEqual([null, "unavailable"])
})

describe("asking whether a model would be admitted", () => {
  const preview = async (g: Gateway, id: string, query = "") =>
    ask(g, READER, "GET", `/_localbase/models/${id}/admission${query}`)

  test("answers what a request would meet, and loads nothing", async () => {
    const g = await newGateway({ fake: true })
    const { json } = await preview(g, CHAT_MODEL)
    expect(json).toMatchObject({ admitted: true, refusal: null, runtime: "llm", pool: "system", modelId: CHAT_MODEL })
    expect(json.requestedBytes).toBeGreaterThan(GIB)
    expect(json.availableBytes).toBe(50 * GIB)
    expect(g.llm.running().modelId).toBe("")
  })

  test("answers the refusal itself when there is no room", async () => {
    const g = await newGateway({ fake: true, noAuth: true, memory: controllerOf(machine(10)) })
    const { json } = await preview(g, CHAT_MODEL)
    const real = await g.chat("hi")
    expect(json.admitted).toBe(false)
    expect(json.refusal).toEqual({
      code: real.error.code,
      jobFailure: false,
      message: real.error.message,
      permanent: false,
      retryAfter: real.headers.get("retry-after"),
      status: real.status
    })
    expect(outcome(real)).toBe("503 insufficient_memory")
  })

  test("of a model not on disk is about the install, unless told to assume it", async () => {
    const g = await newGateway()
    const refusal = async (query: string) => {
      const { admitted, refusal } = (await preview(g, CHAT_MODEL, query)).json
      return [admitted, refusal?.status, refusal?.code]
    }
    const missing = [false, 409, "model_install_consent_required"]
    expect(await refusal("")).toEqual(missing)
    expect(await refusal("?assumeInstalled=true")).toEqual(missing)
    expect(await refusal("?assumeInstalled=1")).toEqual([true, undefined, undefined])
    expect(outcome(await ask(g, READER, "POST", `/_localbase/models/${CHAT_MODEL}/admission`))).toBe(
      "405 method_not_allowed"
    )
    expect(outcome(await preview(g, "nope"))).toBe("404 model_not_found")
    expect(outcome(await preview(g, SPEECH_MODEL))).toBe("501 route_disabled")
  })

  test("asks the runtime the model runs on", async () => {
    const { g } = await mediaGateway("tts", SPEECH_MODEL)
    expect((await preview(g, SPEECH_MODEL)).json).toMatchObject({ admitted: true, runtime: "tts" })
  })
})

test("looking for updates is off until someone who manages the system turns it on", async () => {
  const configure = async ({ store }: Pick<Gateway, "store">) => ({
    updates: new Checker(store, { api: "http://127.0.0.1:1/never", files: "" }, "0.2.0", true)
  })
  const g = await newGateway({ configure })
  const set = (enabled: unknown) => ({ action: "set-check", enabled })
  expect((await ask(g, READER, "GET", UPDATE)).json).toEqual({
    object: "localbase.update",
    enabled: false,
    current: "0.2.0",
    latest: null,
    url: null,
    checkedAt: null,
    updateAvailable: false
  })
  await post(
    g,
    UPDATE,
    [READER, set(true), "403 insufficient_permissions"],
    [keyPrincipal("system", "system:manage", "models:read"), set(true), "200", `"enabled":true`],
    [keyPrincipal("access", "access:manage"), set(false), "200"],
    [HOST, { ...set(true), pad: "x".repeat(5000) }, "413 payload_too_large"]
  )
  expect(g.audits().map(({ ann }) => [ann["event"], ann["actor_id"]])).toEqual([
    ["audit.update-changed", "system"],
    ["audit.update-changed", "access"]
  ])
  for (const bad of [{}, { action: "install" }, set(undefined), set("yes"), { ...set(true), x: 1 }, "nope"])
    await post(g, UPDATE, [HOST, bad, "400 validation_failed"])
  expect((await ask(await newGateway(), HOST, "GET", UPDATE)).status).toBe(501)
})
