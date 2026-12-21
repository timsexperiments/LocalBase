// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The records Handler alone: internal/gateway/host_test.go, update_test.go, usage_test.go and the voice
 * routes, with the runtimes as fakes and a real store, memory controller, usage recorder, update
 * checker and voice store. What needs the whole gateway (a real chat load, detached runs, the instance
 * token's loopback rules, the audit middleware) is the gateway's to test.
 */
import { BunServices } from "@effect/platform-bun"
import { afterAll, describe, expect, test } from "bun:test"
import { ConfigProvider, Effect, Logger, References } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { join } from "node:path"
import { ANONYMOUS, DEFAULT_KEY_SCOPES, PERMISSIONS, type Principal } from "../../../../src/auth/auth.ts"
import type { Spec } from "../../../../src/catalog/spec.ts"
import {
  Handler,
  type LLMRuntime,
  type Options,
  type ServiceRuntime
} from "../../../../src/gateway/admin/records/records.ts"
import { admissionError } from "../../../../src/memory/admission.ts"
import type { AdmissionPreview, Controller } from "../../../../src/memory/controller.ts"
import { type Demand, GIB } from "../../../../src/memory/estimate.ts"
import type { LLM } from "../../../../src/runtime/llm.ts"
import type { Service } from "../../../../src/runtime/service.ts"
import { ModelNotFoundError, NotInstalledError } from "../../../../src/runtime/errors.ts"
import type { Store } from "../../../../src/store/handle.ts"
import { Checker } from "../../../../src/upgrade/check.ts"
import { Recorder } from "../../../../src/usage/usage.ts"
import { make as makeVoices } from "../../../../src/voices/voices.ts"
import { controllerOf, FakeHost, measured } from "../../../memory/memorytest.ts"
import { cleanUpAfterAll, close, open, tempDir, testEnv } from "../../../store/helpers.ts"

cleanUpAfterAll()
const stores: Array<Store> = []
afterAll(async () => {
  for (const st of stores.splice(0)) await close(st)
})

// The real runtimes satisfy the slices the routes use.
export const realRuntimes = (l: LLM, s: Service): readonly [LLMRuntime, ServiceRuntime] => [l, s]

const run = <A, E>(e: Effect.Effect<A, E, never>) =>
  Effect.runPromise(e.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ...testEnv } })))))

const HOST: Principal = { kind: "environment", id: "", name: "", permissions: PERMISSIONS }

const key = (id: string, ...permissions: Array<string>): Principal => ({ kind: "api-key", id, name: id, permissions })

interface Fixture {
  readonly h: Handler
  readonly st: Store
  readonly root: string
  readonly opts: Options
  /** A request as a principal (undefined: anonymous); the answer and what was logged. */
  send(
    p: Principal | undefined,
    method: string,
    path: string,
    body?: string | Uint8Array,
    headers?: Record<string, string>
  ): Promise<{ status: number; body: string; json: () => Record<string, unknown>; headers: Headers; logs: string }>
}

const fixture = async (o: Partial<Options> & { readonly cli?: boolean } = {}): Promise<Fixture> => {
  const root = tempDir()
  const st = await open(join(root, "local-base.db"))
  stores.push(st)
  const as = new Map<string, Principal>()
  let next = 0
  const opts: Options = {
    store: st,
    catalog: { byId: () => undefined },
    memory: controllerOf(new FakeHost({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 0 }, 40 * GIB)),
    runtimes: {},
    caller: Effect.map(HttpServerRequest.HttpServerRequest, (r) => as.get(r.headers["x-test-as"] ?? "") ?? ANONYMOUS),
    localCLI: Effect.succeed(o.cli ?? false),
    usagePrincipal: (p) => ({ kind: p.kind, id: p.id, ok: true }),
    unmatched: Effect.succeed(HttpServerResponse.text("unmatched", { status: 404 })),
    hostname: () => "studio.local",
    ...o
  }
  const h = new Handler(opts)
  const route = (path: string) => {
    if (path.startsWith("/_localbase/host")) return h.hostAPI
    if (path.startsWith("/_localbase/computer-name")) return h.computerNameAPI
    if (path.startsWith("/_localbase/usage")) return h.usageAPI
    if (path.startsWith("/_localbase/update")) return h.updateAPI
    if (path.startsWith("/_localbase/voices")) return h.voicesAPI
    const m = /^\/_localbase\/models\/([^/]+)\/admission/.exec(path)
    if (m !== null) return h.admissionAPI(m[1] ?? "")
    throw new Error("no route " + path)
  }
  return {
    h,
    st,
    root,
    opts,
    send: async (p, method, path, body, headers = {}) => {
      const id = String(next++)
      if (p !== undefined) as.set(id, p)
      const req = new Request("http://127.0.0.1" + path, {
        method,
        headers: { ...headers, "x-test-as": id },
        ...(body === undefined ? {} : { body })
      })
      const lines: Array<string> = []
      const logger = Logger.make(({ message, fiber }) => {
        lines.push(`${JSON.stringify(message)} ${JSON.stringify(fiber.getRef(References.CurrentLogAnnotations))}`)
      })
      const res = await run(
        route(new URL(req.url).pathname).pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(req)),
          Effect.provide(BunServices.layer),
          Effect.provide(Logger.layer([logger]))
        )
      )
      const web = HttpServerResponse.toWeb(res)
      const text = await web.text()
      return {
        status: web.status,
        body: text,
        json: () => JSON.parse(text) as Record<string, unknown>,
        headers: web.headers,
        logs: lines.join("\n")
      }
    }
  }
}

const obj = (v: unknown): Record<string, unknown> => v as Record<string, unknown> // a JSON object in a test's answer

describe("host", () => {
  // Every resident runtime counts, each labelled, and other is what remains.
  test("the memory split", async () => {
    const host = new FakeHost({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 0 }, 40 * GIB)
    const memory = controllerOf(measured(host, { fn: () => 3 * GIB }))
    const llm = fakeLLM({ modelId: "chat-model" })
    const f = await fixture({ memory, runtimes: { llm } })
    const d = (gb: number): Demand => ({
      unifiedBytes: gb * GIB,
      hostBytes: gb * GIB,
      acceleratorBytes: 0,
      confidence: "derived"
    })
    const loaded = await run(memory.reserve("llm", d(4)))
    loaded.materialize(4242)
    const image = await run(memory.reserve("image", d(2)))
    const a = await f.send(HOST, "GET", "/_localbase/host")
    expect(a.status).toBe(200)
    expect(a.headers.get("cache-control")).toBe("no-store")
    const host_ = obj(a.json()["host"])
    expect([host_["name"], host_["nameSource"]]).toEqual(["studio", "system"])
    const m = obj(host_["memory"])
    expect(m["total"]).toEqual({ bytes: 64 * GIB, source: "system" })
    expect(m["available"]).toEqual({ bytes: 40 * GIB, source: "system" })
    expect(m["localBase"]).toEqual({
      bytes: 5 * GIB,
      runtimes: [
        {
          runtime: "image",
          modelId: null,
          bytes: 2 * GIB,
          source: "planned",
          plannedBytes: image.bytes(),
          measuredBytes: null
        },
        {
          runtime: "llm",
          modelId: "chat-model",
          bytes: 3 * GIB,
          source: "measured",
          plannedBytes: loaded.bytes(),
          measuredBytes: 3 * GIB
        }
      ],
      source: "mixed"
    })
    expect(m["other"]).toEqual({ bytes: (64 - 40 - 5) * GIB, source: "derived" })
    expect(m["pressure"]).toBe("healthy")
    expect("settling" in m).toBe(false)
    // Go's map order, and its structs' field order.
    expect(Object.keys(m)).toEqual(["available", "localBase", "other", "pressure", "total"])
    expect(Object.keys(a.json())).toEqual(["capturedAt", "host"])
    image.release()
    loaded.release()
  })

  test("other clamps at zero", async () => {
    const memory = controllerOf(
      new FakeHost({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 0 }, 63 * GIB)
    )
    const f = await fixture({ memory })
    const r = await run(
      memory.reserve("image", {
        unifiedBytes: 10 * GIB,
        hostBytes: 10 * GIB,
        acceleratorBytes: 0,
        confidence: "derived"
      })
    )
    const m = obj(obj((await f.send(HOST, "GET", "/_localbase/host")).json()["host"])["memory"])
    expect(obj(m["other"])["bytes"]).toBe(0)
    r.release()
  })

  // What is not known is null, never a zero that claims nothing is in use.
  test("unknown is null", async () => {
    const memory = controllerOf(new FakeHost({ unified: true, systemCapacity: 0, gpuWorkingSetBytes: 0 }, -1))
    const f = await fixture({ memory })
    const m = obj(obj((await f.send(HOST, "GET", "/_localbase/host")).json()["host"])["memory"])
    for (const k of ["total", "available", "other"]) expect(m[k], k).toEqual({ bytes: null, source: "unavailable" })
    expect(m["pressure"]).toBeNull()
  })

  // settling is there only while refusals for pressure can still happen after memory has recovered.
  test("settling", async () => {
    const host = new FakeHost({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 0 }, 60 * GIB)
    const memory = controllerOf(host)
    const f = await fixture({ memory })
    const settling = async () => {
      const m = obj(obj((await f.send(HOST, "GET", "/_localbase/host")).json()["host"])["memory"])
      return { present: "settling" in m, on: m["settling"] === true }
    }
    // The host reading is shared for a second; each poll takes a fresh one.
    expect((await settling()).present).toBe(false)
    host.avail = 1 * GIB
    await run(memory.poll())
    expect(memory.settling()).toBe(false)
    host.avail = 60 * GIB
    await run(memory.poll())
    expect(memory.settling()).toBe(true)
    await run(memory.poll())
    await run(memory.poll())
    expect(memory.settling()).toBe(false)
  })

  test("activity", async () => {
    let llmActivity = { inFlight: 0, queued: 0 }
    const llm = { ...fakeLLM({ modelId: "" }), activity: () => llmActivity }
    const video = fakeService({ activity: { inFlight: 0, queued: 1 } })
    let runs = 0
    const f = await fixture({ runtimes: { llm, video }, videoJobs: { activeJobs: 2 }, activeRuns: () => runs })
    const activity = async () => obj(obj((await f.send(HOST, "GET", "/_localbase/host")).json()["host"])["activity"])
    let a = await activity()
    expect(a["llm"]).toEqual({ configured: true, inFlight: 0, queued: 0 })
    expect(a["image"]).toEqual({ configured: false, inFlight: 0, queued: 0 })
    // A video job counts while the backend is between requests.
    expect(a["video"]).toEqual({ configured: true, inFlight: 2, queued: 1 })
    expect(a["busy"]).toBe(true)
    expect(a["runs"]).toEqual({ active: 0 })
    expect(Object.keys(a)).toEqual(["busy", "image", "llm", "runs", "stt", "tts", "video"])
    const idle = await fixture({ runtimes: { llm } })
    expect(obj(obj((await idle.send(HOST, "GET", "/_localbase/host")).json()["host"])["activity"])["busy"]).toBe(false)
    llmActivity = { inFlight: 1, queued: 0 }
    runs = 1
    a = await activity()
    expect([obj(a["llm"])["inFlight"], a["runs"], a["busy"]]).toEqual([1, { active: 1 }, true])
  })

  test("the computer name", async () => {
    const f = await fixture()
    const name = async () => {
      const h = obj((await f.send(HOST, "GET", "/_localbase/host")).json()["host"])
      return [h["name"], h["nameSource"]]
    }
    expect(await name()).toEqual(["studio", "system"])
    let a = await f.send(HOST, "PUT", "/_localbase/computer-name", `{"name":"  Kitchen Mac  "}`)
    expect([a.status, a.body]).toEqual([200, `{"name":"Kitchen Mac","nameSource":"setting"}\n`])
    expect(await name()).toEqual(["Kitchen Mac", "setting"])
    for (const bad of [
      `{}`,
      `{"name":"${"x".repeat(65)}"}`,
      `{"name":"a\\u0007b"}`,
      `not json`,
      `{"name":5}`,
      `[]`,
      // json.Unmarshal takes members in order: a later null sets the name back to nil, and a wrong type fails the decode.
      `{"name":"Office","NAME":null}`,
      `{"name":5,"name":"x"}`,
      `{"Name":["x"],"name":"x"}`
    ]) {
      expect((await f.send(HOST, "PUT", "/_localbase/computer-name", bad)).status, bad).toBe(400)
    }
    // The last matching member wins, whatever its case; other members are skipped.
    a = await f.send(HOST, "PUT", "/_localbase/computer-name", `{"name":null,"other":{"name":[1,"}"]},"NaMe":"Den"}`)
    expect([a.status, a.json()["name"]]).toEqual([200, "Den"])
    // 64 characters, not bytes.
    expect((await f.send(HOST, "PUT", "/_localbase/computer-name", `{"name":"${"é".repeat(64)}"}`)).status).toBe(200)
    a = await f.send(HOST, "PUT", "/_localbase/computer-name", `{"name":""}`)
    expect([a.status, a.json()["nameSource"]]).toEqual([200, "system"])
    // 401 before 405, then 403.
    expect((await f.send(undefined, "GET", "/_localbase/computer-name")).status).toBe(401)
    expect((await f.send(HOST, "GET", "/_localbase/computer-name")).status).toBe(405)
    expect((await f.send(key("r", "models:read"), "PUT", "/_localbase/computer-name", `{"name":"x"}`)).status).toBe(403)
    const unnamed = await fixture({
      hostname: () => {
        throw new Error("no name")
      }
    })
    const h = obj((await unnamed.send(HOST, "GET", "/_localbase/host")).json()["host"])
    expect([h["name"], h["nameSource"]]).toEqual([null, "unavailable"])
  })
})

// --- admission -----------------------------------------------------------------------------------

const PREVIEW: AdmissionPreview = {
  requestedBytes: 6 * GIB,
  reserveBytes: 9 * GIB,
  availableBytes: 40 * GIB,
  poolId: "system",
  err: undefined
}
const DEMAND: Demand = { unifiedBytes: 6 * GIB, hostBytes: 6 * GIB, acceleratorBytes: 0, confidence: "derived" }

function fakeLLM(o: {
  modelId?: string
  known?: boolean
  preview?: Effect.Effect<{ preview: AdmissionPreview; demand: Demand }, unknown>
  /** Each call's assumeInstalled. */
  asked?: Array<boolean>
}): LLMRuntime {
  return {
    running: () => ({ modelId: o.modelId ?? "" }),
    activity: () => ({ inFlight: 0, queued: 0 }),
    resolve: () => (o.known === false ? Effect.fail(new ModelNotFoundError()) : Effect.void),
    previewAdmission: (_id, assumeInstalled) => {
      o.asked?.push(assumeInstalled)
      return o.preview ?? Effect.succeed({ preview: PREVIEW, demand: DEMAND })
    }
  }
}

function fakeService(o: {
  running?: string
  activity?: { inFlight: number; queued: number }
  preview?: Effect.Effect<{ preview: AdmissionPreview; demand: Demand; missing: unknown }, unknown>
  /** Each call's assumeInstalled. */
  asked?: Array<boolean>
}): ServiceRuntime {
  return {
    running: () => o.running ?? "",
    activity: () => o.activity ?? { inFlight: 0, queued: 0 },
    previewAdmission: (_id, assumeInstalled) => {
      o.asked?.push(assumeInstalled)
      return o.preview ?? Effect.succeed({ preview: PREVIEW, demand: DEMAND, missing: undefined })
    }
  }
}

const refused = admissionError({
  reason: "system-memory",
  poolId: "system",
  requestedBytes: 30 * GIB,
  availableBytes: 10 * GIB,
  reserveBytes: 9 * GIB,
  confidence: "derived"
})

const catalogOf = (kinds: Record<string, string>): Options["catalog"] => ({
  byId: (id) => (kinds[id] === undefined ? undefined : ({ id, kind: kinds[id] } as unknown as Spec)) // only kind is read
})

describe("admission preview", () => {
  test("admitted, with the figures", async () => {
    const f = await fixture({ runtimes: { llm: fakeLLM({}) } })
    const a = await f.send(HOST, "GET", "/_localbase/models/imported-model/admission")
    expect(a.status).toBe(200)
    expect(a.body).toBe(
      `{"admitted":true,"availableBytes":${40 * GIB},"demandSource":"derived","modelId":"imported-model","pool":"system","refusal":null,"requestedBytes":${6 * GIB},"reserveBytes":${9 * GIB},"runtime":"llm"}\n`
    )
    expect(a.headers.get("cache-control")).toBe("no-store")
  })

  test("a refusal is the real refusal's answer", async () => {
    const llm = fakeLLM({
      preview: Effect.succeed({
        preview: {
          requestedBytes: 30 * GIB,
          reserveBytes: 9 * GIB,
          availableBytes: -1,
          poolId: "system",
          err: refused
        },
        demand: DEMAND
      })
    })
    const f = await fixture({ runtimes: { llm } })
    const p = (await f.send(HOST, "GET", "/_localbase/models/m/admission")).json()
    expect([p["admitted"], p["availableBytes"], p["requestedBytes"]]).toEqual([false, null, 30 * GIB])
    const ref = obj(p["refusal"])
    expect(Object.keys(ref)).toEqual(["code", "jobFailure", "message", "permanent", "retryAfter", "status"])
    expect([ref["code"], ref["jobFailure"], ref["permanent"]]).toEqual(["insufficient_memory", false, false])
    expect(typeof ref["status"]).toBe("number")
  })

  test("an install refusal, a missing model, and a runtime that is off", async () => {
    const install = fakeLLM({ preview: Effect.fail(new NotInstalledError({ modelId: "m" })) })
    let f = await fixture({ runtimes: { llm: install } })
    let p = (await f.send(HOST, "GET", "/_localbase/models/m/admission")).json()
    // Go's LLM.PreviewAdmission returns the zero Demand with NotInstalledError: it stops before estimating.
    expect([p["admitted"], p["demandSource"], p["requestedBytes"]]).toEqual([false, "", null])
    expect(obj(p["refusal"])["code"]).toBe("model_install_consent_required")
    expect(obj(p["refusal"])["status"]).toBe(409)

    f = await fixture({ runtimes: { llm: fakeLLM({ known: false }) } })
    let a = await f.send(HOST, "GET", "/_localbase/models/nowhere/admission")
    expect([a.status, a.json()["error"]]).toEqual([
      404,
      {
        message: "The model 'nowhere' does not exist.",
        type: "invalid_request_error",
        param: "model",
        code: "model_not_found"
      }
    ])
    f = await fixture({ runtimes: { llm: fakeLLM({ preview: Effect.fail(new ModelNotFoundError()) }) } })
    expect((await f.send(HOST, "GET", "/_localbase/models/m/admission")).status).toBe(404)

    f = await fixture({ catalog: catalogOf({ "speech-model": "tts" }) })
    a = await f.send(HOST, "GET", "/_localbase/models/speech-model/admission")
    expect([a.status, obj(a.json()["error"])["message"]]).toEqual([501, "TTS route is disabled."])
    expect((await f.send(HOST, "POST", "/_localbase/models/speech-model/admission")).headers.get("allow")).toBe("GET")
  })

  // host_test.go TestAdmissionPreviewAssumeInstalled, the handler's part: only ?assumeInstalled=1 asks the
  // runtime to assume the install. The runtime's answer to it is tested with the runtime.
  test("assumeInstalled reaches the runtime", async () => {
    const llmAsked: Array<boolean> = []
    const ttsAsked: Array<boolean> = []
    const f = await fixture({
      catalog: catalogOf({ s: "tts" }),
      runtimes: { llm: fakeLLM({ asked: llmAsked }), tts: fakeService({ asked: ttsAsked }) }
    })
    for (const q of [
      "?assumeInstalled=1",
      "",
      "?assumeInstalled=true",
      "?assumeInstalled=0",
      "?assumeInstalled=1&x=2"
    ]) {
      expect((await f.send(HOST, "GET", `/_localbase/models/m/admission${q}`)).status).toBe(200)
      expect((await f.send(HOST, "GET", `/_localbase/models/s/admission${q}`)).status).toBe(200)
    }
    expect(llmAsked).toEqual([true, false, false, false, true])
    expect(ttsAsked).toEqual(llmAsked)
  })

  test("a service install refusal before memory keeps the estimate's confidence", async () => {
    const tts = fakeService({
      preview: Effect.succeed({
        preview: { requestedBytes: 0, reserveBytes: 0, availableBytes: 0, poolId: "", err: undefined },
        demand: DEMAND,
        missing: new NotInstalledError({ modelId: "s" })
      })
    })
    const f = await fixture({ catalog: catalogOf({ s: "tts" }), runtimes: { tts } })
    const p = (await f.send(HOST, "GET", "/_localbase/models/s/admission")).json()
    expect([p["admitted"], p["demandSource"], p["requestedBytes"], p["pool"]]).toEqual([false, "derived", null, null])
    expect(obj(p["refusal"])["code"]).toBe("model_install_consent_required")
  })

  test("a service's missing install, and a video job's failure code", async () => {
    const tts = fakeService({
      preview: Effect.succeed({ preview: PREVIEW, demand: DEMAND, missing: new NotInstalledError({ modelId: "s" }) })
    })
    const video = fakeService({
      preview: Effect.succeed({
        preview: {
          requestedBytes: 30 * GIB,
          reserveBytes: 9 * GIB,
          availableBytes: 10 * GIB,
          poolId: "system",
          err: refused
        },
        demand: DEMAND
      }).pipe(Effect.map((r) => ({ ...r, missing: undefined })))
    })
    const f = await fixture({ catalog: catalogOf({ s: "tts", v: "video" }), runtimes: { tts, video } })
    let p = (await f.send(HOST, "GET", "/_localbase/models/s/admission")).json()
    expect([p["runtime"], p["admitted"], obj(p["refusal"])["code"]]).toEqual([
      "tts",
      false,
      "model_install_consent_required"
    ])
    p = (await f.send(HOST, "GET", "/_localbase/models/v/admission")).json()
    const ref = obj(p["refusal"])
    expect([ref["status"], ref["jobFailure"], ref["code"], ref["retryAfter"]]).toEqual([
      null,
      true,
      "insufficient_memory",
      null
    ])
    expect(typeof ref["message"]).toBe("string")
  })
})

// --- usage ---------------------------------------------------------------------------------------

describe("usage", () => {
  const withUsage = async (cli = false) => {
    const f = await fixture({ cli })
    const usage = await run(Recorder.make(f.st))
    return { ...(await fixture({ store: f.st, usage, cli })), usage }
  }

  test("scopes", async () => {
    const f = await withUsage()
    const a = key("a", ...DEFAULT_KEY_SCOPES)
    const read = (p: Principal | undefined, q: string) => f.send(p, "GET", "/_localbase/usage" + q)
    let r = await read(a, "")
    expect([r.status, r.json()["scope"], r.headers.get("cache-control")]).toEqual([200, "self", "no-store"])
    expect((await read(a, "?principal=a")).status).toBe(200)
    for (const q of ["?scope=all", "?principal=b", "?scope=all&principal=b", "?scope=all&group=principal"]) {
      expect((await read(a, q)).status, q).toBe(403)
    }
    for (const p of [key("m", "models:manage"), key("s", "system:read")]) {
      r = await read(p, "?scope=all&group=principal")
      expect([r.status, r.json()["scope"]]).toEqual([200, "all"])
      // Its own view is still its own; naming another under self is refused.
      expect((await read(p, "?principal=b")).status).toBe(400)
    }
    expect((await read(key("x", "access:manage"), "?scope=all")).status).toBe(403)
    expect((await read(undefined, "")).status).toBe(401)
    for (const q of [
      "?scope=nope",
      "?group=nope",
      "?route=/nope",
      "?range=1y",
      "?range=7d&from=2026-01-01T00:00:00Z"
    ]) {
      const bad = await read(a, q)
      expect([bad.status, obj(bad.json()["error"])["code"]], q).toEqual([400, "validation_failed"])
    }
  })

  // DESIGN §32.5, row by row.
  test("who can clear", async () => {
    const f = await withUsage()
    const clear = `{"action":"clear"}`
    for (const [scopes, want] of [
      [DEFAULT_KEY_SCOPES, 403],
      [["models:manage"], 403],
      [["system:read"], 403],
      [["keys:manage"], 403],
      [["system:manage"], 200],
      [["access:manage"], 200]
    ] as const) {
      expect((await f.send(key("k", ...scopes), "POST", "/_localbase/usage", clear)).status, scopes.join(",")).toBe(
        want
      )
    }
    expect((await f.send(undefined, "POST", "/_localbase/usage", clear)).status).toBe(401)
  })

  test("the instance token is for changes only", async () => {
    const f = await withUsage(true)
    const hdr = { "x-localbase-instance-token": "token" }
    expect((await f.send(undefined, "POST", "/_localbase/usage", `{"action":"clear"}`, hdr)).status).toBe(200)
    expect((await f.send(undefined, "GET", "/_localbase/usage", undefined, hdr)).status).toBe(401)
    const wrong = await withUsage(false)
    expect((await wrong.send(HOST, "POST", "/_localbase/usage", `{"action":"clear"}`, hdr)).status).toBe(401)
  })

  test("changes", async () => {
    const f = await withUsage()
    const admin = key("admin", "system:manage", "system:read")
    const post = (body: string) => f.send(admin, "POST", "/_localbase/usage", body)
    for (const bad of [
      `{}`,
      `{"action":"nope"}`,
      `{"action":"clear","days":3}`,
      `{"action":"clear","before":"yesterday"}`,
      `{"action":"set-retention"}`,
      `{"action":"set-retention","days":0}`,
      `{"action":"set-retention","days":366}`,
      `{"action":"set-retention","days":1.5}`,
      `{"action":"set-recording"}`,
      `{"action":"set-recording","enabled":"yes"}`,
      `{"action":"clear","extra":1}`,
      `not json`
    ]) {
      expect((await post(bad)).status, bad).toBe(400)
    }
    expect((await post(`{"action":"set-retention","days":0}`)).json()["error"]).toMatchObject({
      message: "retention must be from 1 to 365 days.",
      param: "days"
    })
    const big = await post(`{"action":"clear","before":"${"x".repeat(5000)}"}`)
    expect([big.status, big.headers.get("connection")]).toEqual([413, "close"])
    let r = await post(`{"action":"set-retention","days":7}`)
    expect(r.body).toBe(`{"cleared":false,"object":"localbase.usage.settings","recording":true,"retentionDays":7}\n`)
    r = await post(`{"action":"set-recording","enabled":false}`)
    expect([r.status, r.json()["recording"]]).toEqual([200, false])
    r = await post(`{"action":"clear","before":"2026-01-01T00:00:00Z"}`)
    expect([r.status, r.json()["cleared"]]).toEqual([200, true])
    // Audit events carry ids only.
    expect(r.logs).toContain(`"event":"audit.usage-changed"`)
    expect(r.logs).toContain(`"actor_id":"admin"`)
    expect((await f.send(admin, "DELETE", "/_localbase/usage")).headers.get("allow")).toBe("GET, POST")
    const none = await fixture()
    expect((await none.send(admin, "GET", "/_localbase/usage")).status).toBe(501)
  })
})

// --- update --------------------------------------------------------------------------------------

describe("update", () => {
  test("the route", async () => {
    const base = await fixture()
    const updates = new Checker(base.st, { api: "http://127.0.0.1:1/never", files: "" }, "0.2.0", true)
    const f = await fixture({ store: base.st, updates })
    const read = async (p: Principal | undefined) => f.send(p, "GET", "/_localbase/update")
    const reader = key("reader", "models:read")
    let r = await read(reader)
    expect([r.status, r.body]).toEqual([
      200,
      `{"object":"localbase.update","enabled":false,"current":"0.2.0","latest":null,"url":null,"checkedAt":null,"updateAvailable":false}\n`
    ])
    expect((await read(key("i", "inference:chat"))).status).toBe(403)
    expect((await read(undefined)).status).toBe(401)
    const set = (p: Principal | undefined, body: string) => f.send(p, "POST", "/_localbase/update", body)
    const on = `{"action":"set-check","enabled":true}`
    expect((await set(reader, on)).status).toBe(403)
    expect((await set(undefined, on)).status).toBe(401)
    r = await set(key("system", "system:manage", "models:read"), on)
    expect([r.status, r.json()["enabled"]]).toEqual([200, true])
    expect(r.logs).toContain(`"event":"audit.update-changed"`)
    expect((await set(key("access", "access:manage"), `{"action":"set-check","enabled":false}`)).status).toBe(200)
    for (const bad of [
      `{}`,
      `{"action":"install"}`,
      `{"action":"set-check"}`,
      `{"action":"set-check","enabled":"yes"}`,
      `{"action":"set-check","enabled":true,"x":1}`,
      `nope`
    ]) {
      expect((await set(HOST, bad)).status, bad).toBe(400)
    }
    expect((await set(HOST, `{"action":"set-check","enabled":true,"pad":"${"x".repeat(5000)}"}`)).status).toBe(413)
    const person: Principal = { kind: "browser-session", id: "browser:owner", name: "", permissions: ["access:manage"] }
    expect((await set(person, on)).status).toBe(200)
    expect((await read(person)).status).toBe(403)
    expect((await base.send(HOST, "GET", "/_localbase/update")).status).toBe(501)
  })
})

// --- voices --------------------------------------------------------------------------------------

/** A 16-bit mono WAV of noise, seconds long. */
const wav = (seconds: number, rate = 24_000): Uint8Array => {
  const n = seconds * rate
  const b = new DataView(new ArrayBuffer(44 + n * 2))
  const ascii = (at: number, s: string) => [...s].forEach((c, i) => b.setUint8(at + i, c.charCodeAt(0)))
  ascii(0, "RIFF")
  b.setUint32(4, 36 + n * 2, true)
  ascii(8, "WAVE")
  ascii(12, "fmt ")
  b.setUint32(16, 16, true)
  b.setUint16(20, 1, true)
  b.setUint16(22, 1, true)
  b.setUint32(24, rate, true)
  b.setUint32(28, rate * 2, true)
  b.setUint16(32, 2, true)
  b.setUint16(34, 16, true)
  ascii(36, "data")
  b.setUint32(40, n * 2, true)
  let x = 12345
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) >>> 0
    b.setInt16(44 + i * 2, ((x >>> 16) & 0x3fff) - 0x2000, true)
  }
  return new Uint8Array(b.buffer)
}

const form = (parts: ReadonlyArray<{ name: string; value: string | Uint8Array; filename?: string }>) => {
  const chunks: Array<Uint8Array> = []
  const enc = new TextEncoder()
  for (const p of parts) {
    const fn = p.filename === undefined ? "" : `; filename="${p.filename}"`
    chunks.push(enc.encode(`--b\r\nContent-Disposition: form-data; name="${p.name}"${fn}\r\n\r\n`))
    chunks.push(typeof p.value === "string" ? enc.encode(p.value) : p.value)
    chunks.push(enc.encode("\r\n"))
  }
  chunks.push(enc.encode("--b--\r\n"))
  return Buffer.concat(chunks)
}

describe("voices", () => {
  const withVoices = async () => {
    const base = await fixture()
    return fixture({ store: base.st, voices: makeVoices(base.st, base.root) })
  }
  const MULTIPART = { "content-type": "multipart/form-data; boundary=b" }
  const manager = key("m", "models:manage", "models:read")
  const reader = key("r", "models:read")

  test("create, read, rename, replay and delete", async () => {
    const f = await withVoices()
    let r = await f.send(manager, "GET", "/_localbase/voices")
    expect(r.body).toBe(
      `{"canManage":true,"consentStatement":${JSON.stringify((await import("../../../../src/voices/voices.ts")).CONSENT_STATEMENT)},"data":[],"limits":{"maxSeconds":30,"maxUploadBytes":12582912,"maxVoices":32,"minSeconds":3},"object":"list"}\n`
    )
    r = await f.send(
      manager,
      "POST",
      "/_localbase/voices",
      form([
        { name: "name", value: "Narrator" },
        { name: "consent", value: "true" },
        { name: "audio", value: wav(4), filename: "x.mp3" }
      ]),
      MULTIPART
    )
    expect(r.status, r.body).toBe(201)
    const v = r.json()
    expect(Object.keys(v)).toEqual([
      "id",
      "name",
      "durationMs",
      "sizeBytes",
      "sha256",
      "createdAt",
      "consent",
      "createdBy"
    ])
    expect(v["createdBy"]).toBe("api-key:m")
    expect(r.logs).toContain(`"event":"voices.created"`)
    expect(r.logs).not.toContain("Narrator")
    const id = String(v["id"])
    // A reader sees it without its creator, and can't replay it.
    r = await f.send(reader, "GET", "/_localbase/voices/" + id)
    expect([r.status, "createdBy" in r.json()]).toEqual([200, false])
    expect((await f.send(reader, "GET", `/_localbase/voices/${id}/audio`)).status).toBe(403)
    r = await f.send(manager, "GET", `/_localbase/voices/${id}/audio`)
    expect([r.status, r.headers.get("content-type"), r.headers.get("x-content-type-options")]).toEqual([
      200,
      "audio/wav",
      "nosniff"
    ])
    r = await f.send(manager, "PATCH", "/_localbase/voices/" + id, `{"name":"Storyteller"}`)
    expect([r.status, r.json()["name"]]).toEqual([200, "Storyteller"])
    for (const [body, message] of [
      [`[]`, "Invalid input: expected object, received array"],
      [`{}`, "Invalid input: expected string, received undefined"],
      [`{"name":null}`, "Invalid input: expected string, received null"],
      [`{"name":"Ok","b":1,"a":2}`, `Unrecognized keys: "b", "a"`],
      [`{"name":"Ok","2":1}`, `Unrecognized key: "2"`],
      [`{"name":"default"}`, "That name belongs to a built-in voice."]
    ] as const) {
      const bad = await f.send(manager, "PATCH", "/_localbase/voices/" + id, body)
      expect([bad.status, obj(bad.json()["error"])["message"], obj(bad.json()["error"])["code"]], body).toEqual([
        400,
        message,
        "invalid_voice_name"
      ])
    }
    expect((await f.send(manager, "PATCH", "/_localbase/voices/" + id, "nope")).status).toBe(400)
    expect((await f.send(manager, "PATCH", "/_localbase/voices/" + id, `{"name":"${"x".repeat(1100)}"}`)).status).toBe(
      413
    )
    r = await f.send(manager, "DELETE", "/_localbase/voices/" + id)
    expect(r.body).toBe(`{"deleted":true,"id":"${id}","object":"localbase.voice"}\n`)
    r = await f.send(manager, "GET", "/_localbase/voices/" + id)
    expect([r.status, obj(r.json()["error"])["code"]]).toEqual([404, "voice_not_found"])
  })

  test("refusals", async () => {
    const f = await withVoices()
    const create = (parts: Parameters<typeof form>[0], headers = MULTIPART) =>
      f.send(manager, "POST", "/_localbase/voices", form(parts), headers)
    let r = await create([{ name: "name", value: "x" }], { "content-type": "application/json" })
    expect([r.status, obj(r.json()["error"])["code"]]).toEqual([415, "unsupported_media_type"])
    r = await create([{ name: "audio", value: wav(4), filename: "a.wav" }])
    expect(r.json()["error"]).toMatchObject({ code: "invalid_voice_name", param: "name" })
    r = await create([{ name: "name", value: "N" }])
    expect(r.json()["error"]).toMatchObject({ code: "unsupported_audio_format", param: "audio" })
    r = await create([
      { name: "name", value: "N" },
      { name: "audio", value: wav(4), filename: "a.wav" }
    ])
    expect([r.status, r.json()["error"]]).toMatchObject([400, { code: "consent_required", param: "consent" }])
    expect((await f.send(reader, "POST", "/_localbase/voices", form([]), MULTIPART)).status).toBe(403)
    expect((await f.send(undefined, "GET", "/_localbase/voices")).status).toBe(401)
    // Paths that are not a voice are unmatched; methods a path doesn't take are 405.
    for (const path of ["/_localbase/voices/nope", "/_localbase/voices/voice-000000000000/x", "/_localbase/voicesx"]) {
      expect((await f.send(manager, "GET", path)).body, path).toBe("unmatched")
    }
    expect((await f.send(manager, "PUT", "/_localbase/voices")).headers.get("allow")).toBe("GET, POST")
    expect((await f.send(manager, "PUT", "/_localbase/voices/voice-000000000000")).headers.get("allow")).toBe(
      "GET, PATCH, DELETE"
    )
    const off = await fixture()
    expect((await off.send(manager, "GET", "/_localbase/voices")).status).toBe(501)
  })
})

// Keeps the Controller type in use for the fixture's memory slice.
export type MemorySlice = Pick<Controller, "topology">
