// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/gateway/httpx/instance_test.go, and what httpx answers with: the error envelope as Go's
 * json.Encoder writes it, bounded JSON bodies, the management shape, request body deadlines, and the
 * request-scoped notes.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { markLookupFailed, withLookupState } from "../../../src/auth/lookup.ts"
import type { Owner } from "../../../src/root/lock.ts"
import * as ApiError from "../../../src/gateway/httpx/errors.ts"
import { admit, finish, queue, withRunHooks } from "../../../src/gateway/httpx/hooks.ts"
import { instanceTokenMatches } from "../../../src/gateway/httpx/instance.ts"
import { decodeBody, MAX_REQUEST_BYTES, readJSON, typeName } from "../../../src/gateway/httpx/json.ts"
import {
  BodyGuard,
  DeadlineExceeded,
  DEFAULT_LIMITS,
  drainRefused,
  serveOptions,
  withDefaults
} from "../../../src/gateway/httpx/limits.ts"
import {
  MANAGEMENT_MESSAGES,
  managementError,
  managementFailureResponse,
  onlyFields,
  readManagement,
  strictDecode,
  validJSON
} from "../../../src/gateway/httpx/management.ts"
import { BrowserPrincipal, principalFrom } from "../../../src/gateway/httpx/principal.ts"
import { readProblemsJSON } from "../../../src/gateway/httpx/readproblems.ts"
import { CurrentRecorder, markAuthenticated, noteFrom, Recorder, setAuth } from "../../../src/gateway/httpx/recorder.ts"
import { milliseconds, round2, utf16Length } from "../../../src/gateway/httpx/timing.ts"
import { unchanged, withChangeNote } from "../../../src/gateway/httpx/unchanged.ts"
import { ReadError } from "../../../src/store/errors.ts"

const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(e)

const owner = (instanceToken: string): Owner => ({
  version: 1,
  instanceId: "i",
  root: "/r",
  rootHash: "h",
  pid: 1,
  startedAt: "",
  host: "127.0.0.1",
  port: 1,
  instanceToken,
  serviceId: "",
  serviceToken: ""
})

describe("instance token", () => {
  const o = owner("the-token")
  test.each([
    ["the token", o, "the-token", true],
    ["another of the same length", o, "the-tokex", false],
    ["a prefix", o, "the-toke", false],
    ["nothing sent", o, "", false],
    ["no owner", undefined, "the-token", false],
    ["no owner and nothing sent", undefined, "", false],
    ["an owner with no token, and nothing sent", owner(""), "", false]
  ])("%s", (_name, ow, sent, want) => {
    const headers = new Headers()
    if (sent !== "") headers.set("X-Localbase-Instance-Token", sent)
    expect(instanceTokenMatches(ow, headers)).toBe(want)
  })
})

const bodyOf = async (r: HttpServerResponse.HttpServerResponse): Promise<string> => {
  const web = HttpServerResponse.toWeb(r)
  return web.text()
}

describe("errors", () => {
  test("the envelope is written as json.Encoder writes it", async () => {
    const r = ApiError.toResponse(ApiError.modelNotFound("<a&b>"))
    expect(r.status).toBe(404)
    expect(HttpServerResponse.toWeb(r).headers.get("content-type")).toBe("application/json")
    expect(await bodyOf(r)).toBe(
      `{"error":{"message":"The model '\\u003ca\\u0026b\\u003e' does not exist.","type":"invalid_request_error","param":"model","code":"model_not_found"}}\n`
    )
    const web = ApiError.toWebResponse(ApiError.serviceUnavailable("LLM"))
    expect(web.headers.get("retry-after")).toBe("5")
    expect(await web.text()).toBe(
      `{"error":{"message":"LLM service is currently restarting or unavailable. Please try again shortly.","type":"api_error","param":null,"code":"service_unavailable"}}\n`
    )
  })

  test.each([
    [ApiError.routeDisabled(), 404, "route_disabled", "This endpoint is not exposed by this gateway."],
    [ApiError.notConfigured("Speech"), 501, "route_disabled", "Speech route is disabled."],
    [ApiError.upstreamFailure("x"), 502, "upstream_error", "x"],
    [ApiError.requestTimedOut(), 408, "request_timeout", "The request body did not arrive in time."],
    [ApiError.badRequest("m"), 400, "validation_failed", "m"]
  ])("%#: %p", (e, status, code, message) => {
    expect([e.status, e.code, e.message]).toEqual([status, code, message])
  })

  test("a failed credential lookup is a 503, not a 401 or 403", async () => {
    expect((await run(withLookupState(ApiError.unauthorizedHere))).status).toBe(401)
    expect((await run(withLookupState(ApiError.forbiddenHere))).status).toBe(403)
    expect(await run(withLookupState(ApiError.lookupFailure))).toBeUndefined()
    const failed = <A>(e: Effect.Effect<A>) => run(withLookupState(Effect.andThen(markLookupFailed, e)))
    expect((await failed(ApiError.unauthorizedHere)).code).toBe("service_unavailable")
    expect((await failed(ApiError.forbiddenHere)).status).toBe(503)
    expect((await failed(ApiError.lookupFailure))?.message).toBe(
      "Authentication service is currently restarting or unavailable. Please try again shortly."
    )
  })
})

const request = (body: string | Uint8Array, headers: Record<string, string> = {}) =>
  HttpServerRequest.fromWeb(new Request("http://127.0.0.1/x", { method: "POST", body, headers }))

/** A request whose client sends part of a body and then goes away: the server aborts its signal. */
const abandoned = (headers: Record<string, string> = {}) => {
  const gone = new AbortController()
  const body = new ReadableStream<Uint8Array>({
    start: (c) => c.enqueue(new TextEncoder().encode(`{"a":`)),
    pull: (c) => {
      gone.abort()
      c.error(new Error("The connection was closed."))
    }
  })
  return HttpServerRequest.fromWeb(
    new Request("http://127.0.0.1/x", { method: "POST", body, headers, signal: gone.signal, duplex: "half" })
  )
}

/** A request whose body fails to read while its client is still there. */
const unreadable = () =>
  HttpServerRequest.fromWeb(
    new Request("http://127.0.0.1/x", {
      method: "POST",
      body: new ReadableStream<Uint8Array>({ pull: (c) => c.error(new Error("broken")) }),
      duplex: "half"
    })
  )

const BOM = "\ufeff"
const nested = (n: number) => `{"a":${"[".repeat(n)}${"]".repeat(n)}}`

const readWith = <A, E>(e: Effect.Effect<A, E, HttpServerRequest.HttpServerRequest>, body: string, headers = {}) =>
  run(Effect.result(Effect.provideService(e, HttpServerRequest.HttpServerRequest, request(body, headers))))

describe("JSON bodies", () => {
  test("an object passes through, unknown fields and all", async () => {
    const r = await readWith(readJSON, `{"model":"m","extra":{"a":[1,2]}}`)
    expect(r._tag === "Success" && r.success).toEqual({ model: "m", extra: { a: [1, 2] } })
  })

  test.each([
    ["", "Invalid JSON payload."],
    ["{", "Invalid JSON payload."],
    [`{"a":1} x`, "Invalid JSON payload."],
    [`{"a":1}{}`, "Invalid JSON payload."],
    ["[1]", "Validation failed: : Invalid input: expected object, received array"],
    ["null", "Validation failed: : Invalid input: expected object, received null"],
    [`"s"`, "Validation failed: : Invalid input: expected object, received string"],
    ["1.5", "Validation failed: : Invalid input: expected object, received number"],
    ["true", "Validation failed: : Invalid input: expected object, received boolean"]
  ])("%p is refused", async (body, message) => {
    const r = await readWith(readJSON, body)
    expect(r._tag === "Failure" && [r.failure.status, r.failure.message]).toEqual([400, message])
  })

  // json.Decoder.More does not count a closing bracket as another value.
  test("what Go's decoder accepts after the value", () => {
    expect(decodeBody(` {"a":1} \n`)).toEqual({ value: { a: 1 } })
    expect(decodeBody(`{"a":1}}`)).toEqual({ value: { a: 1 } })
    expect(decodeBody(`{"a":1}]x`)).toEqual({ value: { a: 1 } })
    expect(decodeBody(`{"a":"}"}`)).toEqual({ value: { a: "}" } })
    expect(decodeBody(`1 2`)).toBeUndefined()
  })

  test("past 25 MiB is a 413 that closes the connection", async () => {
    const declared = await readWith(readJSON, "{}", { "content-length": String(MAX_REQUEST_BYTES + 1) })
    expect(declared._tag === "Failure" && declared.failure.status).toBe(413)
    const big = await readWith(readJSON, `{"a":"${"x".repeat(MAX_REQUEST_BYTES)}"}`)
    expect(big._tag === "Failure" && [big.failure.status, big.failure.headers]).toEqual([413, { connection: "close" }])
  })

  test("a client that went away mid-body is a 499 with no body; another failed read is a 400", async () => {
    const gone = await run(
      Effect.result(Effect.provideService(readJSON, HttpServerRequest.HttpServerRequest, abandoned()))
    )
    expect(gone._tag === "Failure" && gone.failure.status).toBe(499)
    if (gone._tag !== "Failure") throw new Error("read")
    const web = HttpServerResponse.toWeb(ApiError.toResponse(gone.failure))
    expect([web.status, await web.text(), web.headers.get("content-type")]).toEqual([499, "", null])
    expect(await ApiError.toWebResponse(gone.failure).text()).toBe("")
    const broken = await run(
      Effect.result(Effect.provideService(readJSON, HttpServerRequest.HttpServerRequest, unreadable()))
    )
    expect(broken._tag === "Failure" && [broken.failure.status, broken.failure.message]).toEqual([
      400,
      "Invalid JSON payload."
    ])
  })

  test("a byte order mark is refused, as Go's decoder refuses it", async () => {
    const r = await readWith(readJSON, BOM + "{}")
    expect(r._tag === "Failure" && [r.failure.status, r.failure.message]).toEqual([400, "Invalid JSON payload."])
  })

  test("Go's nesting limit: 10000 deep is read, 10001 is not", () => {
    expect(decodeBody(nested(9999))).toBeDefined()
    expect(decodeBody(nested(10000))).toBeUndefined()
    expect(decodeBody(`"[[[" `)).toEqual({ value: "[[[" })
  })

  test("type names", () => {
    expect([null, "", 1, true, [], {}, undefined].map(typeName)).toEqual([
      "null",
      "string",
      "number",
      "boolean",
      "array",
      "object",
      "unknown"
    ])
  })
})

describe("management", () => {
  test("errors carry the listed message and are never stored", async () => {
    const r = managementError(404, "key_not_found")
    const web = HttpServerResponse.toWeb(r)
    expect(web.status).toBe(404)
    expect(web.headers.get("cache-control")).toBe("no-store")
    expect(await web.text()).toBe(`{"error":{"code":"key_not_found","message":"The API key was not found."}}\n`)
    expect(Object.keys(MANAGEMENT_MESSAGES).length).toBe(18)
    expect(await HttpServerResponse.toWeb(managementError(400, "unknown")).text()).toBe(
      `{"error":{"code":"unknown","message":""}}\n`
    )
  })

  test("bodies must be JSON within 64 KiB", async () => {
    const ok = await readWith(readManagement, ` {"action":"x"} `)
    expect(ok._tag === "Success" && ok.success).toBe(` {"action":"x"} `)
    for (const [body, status, headers] of [
      ["{", 400, {}],
      [`{} {}`, 400, {}],
      ["", 400, {}],
      [`"${"x".repeat(64 * 1024)}"`, 413, {}],
      ["{}", 413, { "content-length": String(64 * 1024 + 1) }]
    ] as const) {
      const r = await readWith(readManagement, body, headers)
      expect(r._tag === "Failure" && r.failure.status).toBe(status)
    }
    const bom = await readWith(readManagement, BOM + "{}")
    expect(bom._tag === "Failure" && [bom.failure.status, bom.failure.code]).toEqual([400, "validation_failed"])
    const deep = await readWith(readManagement, nested(10000))
    expect(deep._tag === "Failure" && deep.failure.code).toBe("validation_failed")
    expect([validJSON(nested(9999)), validJSON(nested(10000)), validJSON(BOM + "1")]).toEqual([true, false, false])
  })

  test("a refused body is a typed failure; its answer is Go's", async () => {
    const gone = await run(
      Effect.result(Effect.provideService(readManagement, HttpServerRequest.HttpServerRequest, abandoned()))
    )
    if (gone._tag !== "Failure") throw new Error("read")
    expect([gone.failure._tag, gone.failure.status, gone.failure.code]).toEqual([
      "ManagementBodyError",
      499,
      "request_aborted"
    ])
    const web = HttpServerResponse.toWeb(managementFailureResponse(gone.failure))
    expect([web.status, web.headers.get("cache-control"), await web.text()]).toEqual([
      499,
      "no-store",
      `{"error":{"code":"request_aborted","message":"The management request was cancelled."}}\n`
    ])
    const broken = await run(
      Effect.result(Effect.provideService(readManagement, HttpServerRequest.HttpServerRequest, unreadable()))
    )
    expect(broken._tag === "Failure" && [broken.failure.status, broken.failure.code]).toEqual([
      400,
      "validation_failed"
    ])
  })

  test("strict decoding", () => {
    const fields = { action: "string", keyId: "string", scopes: "strings" } as const
    expect(strictDecode(`{"action":"a","KEYID":"k"}`, fields)).toEqual({ action: "a", keyId: "k" })
    expect(strictDecode(`{"action":"a","other":1}`, fields)).toBeUndefined()
    expect(strictDecode(`{"action":1}`, fields)).toBeUndefined()
    expect(strictDecode(`{"action":null}`, fields)).toEqual({})
    expect(strictDecode(`null`, fields)).toEqual({})
    expect(strictDecode(`{"action":"a"} trailing`, fields)).toEqual({ action: "a" })
    expect(strictDecode(`[]`, fields)).toBeUndefined()
    expect(strictDecode(`{`, fields)).toBeUndefined()
    // Go's nesting limit holds here too.
    expect(strictDecode(nested(9999), { a: "any" })).toBeDefined()
    expect(strictDecode(nested(10000), { a: "any" })).toBeUndefined()
    expect([onlyFields(nested(9999), "a"), onlyFields(nested(10000), "a")]).toEqual([true, false])
  })

  test("only fields", () => {
    expect(onlyFields(`{"action":"x","a":1}`, "a")).toBe(true)
    expect(onlyFields(`{"action":null,"a":1}`, "a")).toBe(true)
    expect(onlyFields(`{"a":null}`, "a")).toBe(false)
    expect(onlyFields(`{"b":1}`, "a")).toBe(false)
    expect(onlyFields(`null`, "a")).toBe(true)
    expect(onlyFields(`[]`, "a")).toBe(false)
    expect(onlyFields(`{`, "a")).toBe(false)
  })
})

/** A body that arrives as the test feeds it. */
const feed = () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({
    start: (c) => {
      controller = c
    }
  })
  // A push after the guard stopped the body goes nowhere, as bytes sent to a closed connection do.
  const push = (s: string) => {
    try {
      controller.enqueue(new TextEncoder().encode(s))
    } catch {
      // Cancelled.
    }
  }
  return { stream, push, end: () => controller.close() }
}

describe("limits", () => {
  test("defaults, and only limits above zero replace them", () => {
    expect(withDefaults({})).toEqual(DEFAULT_LIMITS)
    expect(withDefaults({ preAuthBody: 5, idle: 0, uploadStall: -1 })).toEqual({ ...DEFAULT_LIMITS, preAuthBody: 5 })
    expect(DEFAULT_LIMITS).toEqual({
      readHeader: 30_000,
      idle: 120_000,
      maxHeaderBytes: 64 << 10,
      preAuthBody: 30_000,
      uploadStall: 120_000,
      uploadTotal: 3_600_000,
      refusedDrain: 2_000,
      refusedDrainBytes: 1 << 20,
      writeStall: 60_000
    })
    expect(serveOptions({})).toEqual({ idleTimeout: 120 })
    expect(serveOptions({ idle: 10 * 60_000 })).toEqual({ idleTimeout: 255 })
  })

  test("a body that stops arriving before the caller authenticates passes its deadline", async () => {
    const f = feed()
    const g = new BodyGuard(f.stream, withDefaults({ preAuthBody: 50 }))
    f.push("a")
    expect(new TextDecoder().decode(await g.read())).toBe("a")
    await expect(g.read()).rejects.toBeInstanceOf(DeadlineExceeded)
    expect(g.expired).toBe(true)
    // The body is stopped, as Go's connection is.
    await expect(g.read()).rejects.toBeInstanceOf(DeadlineExceeded)
  })

  test("an authenticated upload only has to keep moving", async () => {
    const f = feed()
    const g = new BodyGuard(f.stream, withDefaults({ preAuthBody: 60, uploadStall: 150 }))
    g.authenticated()
    for (let i = 0; i < 4; i++) {
      setTimeout(() => f.push("x"), 40)
      expect(await g.read()).toBeDefined() // 160 ms in: past the pre-auth deadline
    }
    setTimeout(() => f.end(), 40)
    expect(await g.read()).toBeUndefined()
    expect(g.done).toBe(true)
    expect(g.expired).toBe(false)
  })

  test("an authenticated upload is bounded however well it moves", async () => {
    const f = feed()
    const g = new BodyGuard(f.stream, withDefaults({ preAuthBody: 1000, uploadStall: 1000, uploadTotal: 100 }))
    g.authenticated()
    const reads = async () => {
      for (;;) {
        setTimeout(() => f.push("x"), 20)
        await g.read()
      }
    }
    await expect(reads()).rejects.toBeInstanceOf(DeadlineExceeded)
  })

  test("a refused body is drained within bounds", async () => {
    const small = feed()
    small.push("rest")
    small.end()
    expect(await run(drainRefused(new Headers(), new BodyGuard(small.stream, DEFAULT_LIMITS)))).toEqual({
      close: false
    })
    // Too much to drain: the connection closes after the answer.
    const big = feed()
    big.push("x".repeat(100))
    big.end()
    const limits = withDefaults({ refusedDrainBytes: 10 })
    expect(await run(drainRefused(new Headers(), new BodyGuard(big.stream, limits)))).toEqual({ close: true })
    // Too slow to drain: a drain that times out is no expired request.
    const slow = feed()
    const g = new BodyGuard(slow.stream, withDefaults({ refusedDrain: 30 }))
    expect(await run(drainRefused(new Headers(), g))).toEqual({ close: true })
    expect(g.expired).toBe(false)
    // A client waiting to be told to send has nothing to read.
    const waiting = new BodyGuard(feed().stream, DEFAULT_LIMITS)
    expect(await run(drainRefused(new Headers({ Expect: "100-Continue" }), waiting))).toEqual({ close: true })
    // A body that has ended needs nothing.
    const ended = feed()
    ended.end()
    const done = new BodyGuard(ended.stream, DEFAULT_LIMITS)
    await done.read()
    expect(await run(drainRefused(new Headers(), done))).toEqual({ close: false })
    // No guard (in process): only the byte bound.
    const inProcess = feed()
    inProcess.push("abc")
    inProcess.end()
    expect(await run(drainRefused(new Headers(), undefined, inProcess.stream))).toEqual({ close: false })
  })

  test("a request whose body passed its deadline is discarded, and answered with a 408", async () => {
    const f = feed()
    const rec = new Recorder({
      headers: new Headers(),
      writeHeader: () => {},
      write: (b) => Effect.succeed({ n: b.length })
    })
    rec.body = new BodyGuard(f.stream, withDefaults({ preAuthBody: 20 }))
    const r = await run(
      Effect.result(
        Effect.provideService(readJSON, HttpServerRequest.HttpServerRequest, request("{}")).pipe(
          Effect.provideService(CurrentRecorder, rec)
        )
      )
    )
    expect(r._tag === "Failure" && r.failure.status).toBe(400)
    expect(rec.discarding()).toBe(true)
    rec.writeHeader(400) // what the handler answers goes nowhere
    expect(rec.status).toBe(0)
    rec.timeoutAnswer = true
    rec.writeHeader(408)
    expect(rec.finalStatus()).toBe(408)
  })

  test("a refusal does not wait for a body it has not read", () => {
    const headers = new Headers()
    const rec = new Recorder({ headers, writeHeader: () => {}, write: (b) => Effect.succeed({ n: b.length }) })
    rec.body = new BodyGuard(feed().stream, DEFAULT_LIMITS)
    rec.writeHeader(403)
    expect(headers.get("connection")).toBe("close")
  })
})

describe("request notes", () => {
  const recorder = () =>
    new Recorder({ headers: new Headers(), writeHeader: () => {}, write: (b) => Effect.succeed({ n: b.length }) })

  test("setAuth records the principal and gives an authenticated caller the longer budget", async () => {
    const rec = recorder()
    const f = feed()
    rec.body = new BodyGuard(f.stream, withDefaults({ preAuthBody: 30, uploadStall: 1000 }))
    await run(
      Effect.provideService(setAuth({ kind: "api-key", id: "k", name: "", permissions: [] }), CurrentRecorder, rec)
    )
    expect(rec.auth?.id).toBe("k")
    setTimeout(() => f.push("late"), 80)
    expect(new TextDecoder().decode(await rec.body.read())).toBe("late")
    // Outside a recorded request, nothing happens.
    await run(setAuth({ kind: "api-key", id: "k", name: "", permissions: [] }))
    await run(markAuthenticated)
    expect(await run(noteFrom)).toBeUndefined()
  })

  test("the usage note is the recorder's", async () => {
    const rec = recorder()
    const note = await run(Effect.provideService(noteFrom, CurrentRecorder, rec))
    if (note === undefined) throw new Error("no note")
    note.model = "m"
    expect(rec.usage.model).toBe("m")
  })

  test("run hooks", async () => {
    const seen: Array<string> = []
    const steps = Effect.all([queue, admit, finish("done")])
    await run(steps) // no hooks: nothing
    await run(
      steps.pipe(
        withRunHooks({ queued: () => seen.push("q"), admitted: () => seen.push("a"), finished: (s) => seen.push(s) })
      )
    )
    expect(seen).toEqual(["q", "a", "done"])
  })

  test("change notes", async () => {
    expect(await run(withChangeNote(unchanged))).toEqual({ value: undefined, unchanged: true })
    expect(await run(withChangeNote(Effect.succeed(1)))).toEqual({ value: 1, unchanged: false })
    await run(unchanged) // not audited: nothing to mark
  })

  test("principals", async () => {
    expect((await run(principalFrom)).kind).toBe("anonymous")
    const p = { kind: "browser-session", id: "x", name: "", permissions: [] }
    expect(await run(Effect.provideService(BrowserPrincipal, BrowserPrincipal, p))).toBe(p)
  })
})

describe("small things", () => {
  test("timing", () => {
    expect(milliseconds(1.2345678)).toBe(1.234)
    expect(round2(1.005 * 1000) / 1000).toBeCloseTo(1.005, 3)
    expect(round2(2.345)).toBe(2.35)
    expect(round2(-0.125)).toBe(-0.13)
  })

  test("UTF-16 length", () => {
    expect(utf16Length("a€😀")).toBe(4)
  })

  test("read problems", () => {
    const busy = new ReadError({ step: "keys", cause: { code: "SQLITE_BUSY" }, kind: "" })
    expect(readProblemsJSON([busy])).toEqual([{ step: "keys", reason: busy.reason() }])
    expect(readProblemsJSON([])).toEqual([])
  })
})
