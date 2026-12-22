// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What happens around every route: what --no-auth refuses, OPTIONS, a handler that dies, the request log and span. */
import { describe, expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import { HttpServerResponse } from "effect/http"
import { modelIdFromPath } from "../../../src/gateway/audit.ts"
import { targetHost, temporaryAcceptError } from "../../../src/gateway/listener.ts"
import { pathUnescape } from "../../../src/gateway/mux.ts"
import { Sampler } from "../../../src/obs/sampler.ts"
import { makeTracer, type RunSpan, StatusUnset } from "../../../src/otlp/trace.ts"
import { type Gateway, newGateway, type Options, raw, waitFor } from "../gatewaytest.ts"
import { matrixBody } from "./matrix.ts"

const REFUSED = "no_auth_request_refused"

describe("without authentication", () => {
  test("only this computer's own requests are served", async () => {
    const g = await newGateway({ noAuth: true })
    const port = g.listening.port
    const self = `127.0.0.1:${port}`
    const refused = async (path: string, host: string, headers: Record<string, string>) =>
      (await raw(port, "POST", path, { "Content-Type": "application/json", ...headers }, "{}", host)).error.code ===
      REFUSED
    const problems: Array<string> = []
    for (const path of [
      "/v1/chat/completions",
      "/app/api/v1/chat/completions",
      "/_localbase/runs/v1/chat/completions"
    ]) {
      for (const [what, host, headers, want] of [
        ["a foreign Origin", self, { Origin: "https://evil.example" }, true],
        ["another port", self, { Origin: "http://127.0.0.1:1" }, true],
        ["a null Origin", self, { Origin: "null" }, true],
        ["a cross-site fetch", self, { "Sec-Fetch-Site": "cross-site" }, true],
        ["a same-site fetch", self, { "Sec-Fetch-Site": "same-site" }, true],
        ["a rebound Host", "evil.example", {}, true],
        ["a rebound Host and Origin", "evil.example", { Origin: "http://evil.example" }, true],
        ["a LAN Host", "192.168.1.9:2273", {}, true],
        ["X-Forwarded-For", self, { "X-Forwarded-For": "203.0.113.9" }, true],
        ["Forwarded", self, { Forwarded: "for=203.0.113.9" }, true],
        ["Cf-Connecting-Ip", self, { "Cf-Connecting-Ip": "203.0.113.9" }, true],
        ["no browser", self, {}, false],
        ["its own page", self, { Origin: "http://" + self, "Sec-Fetch-Site": "same-origin" }, false],
        ["localhost", `localhost:${port}`, {}, false],
        ["the address bar", self, { "Sec-Fetch-Site": "none" }, false]
      ] as const) {
        if ((await refused(path, host, headers)) !== want) problems.push(`${path} ${what}`)
      }
    }
    expect(problems).toEqual([])
    expect((await raw(port, "GET", "/health", {}, "", "evil.example")).status).toBe(403)
    expect((await raw(port, "GET", "/health", { "Sec-Fetch-Site": "cross-site" })).status).toBe(200)
  })

  test("the host an absolute-form target names is the request's host", async () => {
    const g = await newGateway({ noAuth: true })
    const port = g.listening.port
    const foreign = await raw(port, "GET", "http://evil.example/health", {}, "", `localhost:${port}`)
    expect([foreign.status, foreign.error.code]).toEqual([403, REFUSED])
    expect((await raw(port, "GET", `http://localhost:${port}/health`, {}, "", "evil.example")).status).toBe(200)
  })

  test("those rules don't reach an authenticated gateway", async () => {
    const g = await newGateway()
    const headers = { Authorization: "Bearer " + (await g.key("models:read")), "X-Forwarded-For": "203.0.113.9" }
    expect((await raw(g.listening.port, "GET", "/v1/models", headers, "", "localbase.example.org")).status).toBe(200)
  })
})

test.each([
  ["GET", "/v1/models", undefined],
  ["OPTIONS", "*", undefined],
  ["GET", "http://user@evil.example:8080?x=1", "evil.example:8080"],
  ["GET", "http:///path", undefined],
  ["CONNECT", "evil.example:443", "evil.example:443"]
])("the host %s %s names is %p", (method, target, host) => {
  expect(targetHost(method, target)).toBe(host)
})

test("OPTIONS is refused before any handler, and logged under its route", async () => {
  const g = await newGateway({ whole: true })
  const [body, type] = matrixBody()
  for (const path of ["/v1/audio/transcriptions", "/v1/models", "/_localbase/api-keys", "/no/such/route", "/health"]) {
    const r = await raw(g.listening.port, "OPTIONS", path, { "Content-Type": type }, body)
    expect([path, r.status]).toEqual([path, 403])
  }
  expect(g.llm.snapshot().state).toBe("idle")
  const lines = g.logs.events("http.request").map((e) => [e.ann["http.path"], e.ann["http.status"]])
  expect(lines).toContainEqual(["/v1/models", 403])
})

test.each([
  ["/\\evil.example//", "/%5Cevil.example/"],
  ["//evil.example//", "/evil.example/"],
  ["/v1//models?next=\\evil", "/v1/models?next=%5Cevil"],
  ["/v1//models/a%2Fb", "/v1/models/a%2Fb"]
])("%s is redirected within this gateway", async (target, location) => {
  const g = await newGateway()
  const r = await raw(g.listening.port, "GET", target)
  expect([r.status, r.headers.get("location")]).toEqual([301, location])
})

test("a guarded handler is reached by no method without a credential", async () => {
  const g = await newGateway()
  let reached = 0
  const handler = Effect.sync(() => {
    reached++
    return HttpServerResponse.empty()
  })
  g.server.mux.handle("/test/guarded", g.server.guard("", handler))
  for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "TRACE", "CONNECT"])
    expect([method, (await raw(g.listening.port, method, "/test/guarded")).status]).toEqual([method, 401])
  expect(reached).toBe(0)
})

describe("a handler that dies", () => {
  test("is a 503 that says nothing of why, logged before the request it answered", async () => {
    const g = await newGateway()
    g.server.mux.handle("/test/dies", Effect.die(new Error("SELECT secret FROM /private/path")))
    const r = await g.send("GET", "/test/dies")
    expect([r.status, r.error.code, r.headers.has("retry-after")]).toEqual([503, "service_unavailable", true])
    expect(r.body).not.toMatch(/SELECT|secret|private/)
    const events = g.logs.records.filter((e) => /http\.(panic|request)/.test(String(e.ann["event"])))
    expect(events.map((e) => e.ann["event"])).toEqual(["http.panic", "http.request"])
    expect(events[0]?.ann["error"]).toBe("SELECT secret FROM /private/path")
  })

  test("resets the connection once it has sent something", async () => {
    const g = await newGateway()
    const half = Stream.concat(Stream.make(new TextEncoder().encode("data: {}\n\n")), Stream.die("boom"))
    g.server.mux.handle("/test/half", Effect.succeed(HttpServerResponse.stream(half)))
    const r = await g.fetch("/test/half")
    expect(r.status).toBe(200)
    expect(await r.text().catch(() => "broken")).toBe("broken")
  })
})

test("every answer carries its request id", async () => {
  const g = await newGateway({ noAuth: true })
  g.server.mux.handle("/test/dies", Effect.die(new Error("boom")))
  for (const [method, path, host, status] of [
    ["GET", "/v1/models", undefined, 200],
    ["OPTIONS", "/v1/models", undefined, 403],
    ["GET", "/v1/models", "localbase.example.org", 403],
    ["GET", "/test/dies", undefined, 503]
  ] as const) {
    const r = await raw(g.listening.port, method, path, {}, "", host)
    expect([path, r.status, r.headers.get("x-localbase-request-id")]).toEqual([
      path,
      status,
      expect.stringMatching(/^lbreq_[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
    ])
  }
})

describe("the request log", () => {
  const sampled = async (everyMs: number, burst: number, o: Options = {}) => {
    const g = await newGateway(o)
    g.server.anonLog = new Sampler(everyMs, burst)
    const times = async (n: number, path: string, token?: string, method = "GET") => {
      const r = await Promise.all(
        Array.from({ length: n }, () => g.send(method, path, token === undefined ? {} : { token }))
      )
      return [...new Set(r.map((x) => x.status))]
    }
    return { g, times }
  }
  const HOUR = 3_600_000
  const lines = (g: Gateway) => g.logs.events("http.request").length
  const summaries = (g: Gateway) =>
    g.logs
      .events("http.anonymous-summary")
      .map(({ level, ann }) => [level, ann["count"], ann["refused_total"], ann["admin_refused_total"]])
  const stop = (g: Gateway) => Effect.runPromise(Effect.provide(g.server.logHeldBack(), g.logs.layer))

  test("counts requests with no credential past a burst, and says so when the gateway stops", async () => {
    const { g, times } = await sampled(HOUR, 5)
    expect(await times(100, "/v1/models")).toEqual([401])
    expect(await times(20, "/v1/models", "lb_notarealkeyatall")).toEqual([401])
    expect(await times(7, "/_localbase/api-keys", undefined, "POST")).toEqual([401])
    expect(lines(g)).toBe(5)
    expect(await times(10, "/v1/models", await g.key("models:read"))).toEqual([200])
    expect(lines(g)).toBe(15)
    expect(g.logged()).not.toContain("lb_notarealkeyatall")
    expect(summaries(g)).toEqual([])
    await stop(g)
    await stop(g)
    expect(summaries(g)).toEqual([
      ["Warn", 122, 127, 7],
      ["Info", 0, 127, 7]
    ])
  })

  test("sums up what it held back with whatever comes later", async () => {
    const { g, times } = await sampled(200, 5)
    await times(50, "/v1/models")
    await Bun.sleep(250)
    await times(1, "/health")
    expect(summaries(g).reduce((n, s) => n + Number(s[1]), lines(g))).toBe(50)
  })

  test("counts only refusals as refused, and server errors apart from them", async () => {
    const { g, times } = await sampled(HOUR, 1)
    for (const status of [404, 403, 500])
      g.server.mux.handle(`/test/${status}`, Effect.succeed(HttpServerResponse.empty({ status })))
    await times(20, "/test/404")
    await times(3, "/test/403")
    await times(25, "/test/500")
    expect(g.logs.events("http.request").filter((e) => e.ann["http.status"] === 500).length).toBe(20)
    await stop(g)
    expect(summaries(g)).toEqual([["Warn", 27, 3, 0]])
  })

  test("has nothing to sum up when it is quiet, or without authentication", async () => {
    const quiet = await sampled(HOUR, 5)
    await quiet.times(20, "/health")
    const open = await sampled(HOUR, 5, { noAuth: true })
    await open.times(40, "/v1/models")
    for (const { g } of [quiet, open]) await stop(g)
    expect([summaries(quiet.g), summaries(open.g)]).toEqual([[], []])
    expect([lines(quiet.g), lines(open.g)]).toEqual([0, 40])
  })
})

describe("the server span", () => {
  const PARENT = "0af7651916cd43dd8448eb211c80319c"
  const PARENT_SPAN = "b7ad6b7169203331"
  const traced = async () => {
    const ended: Array<RunSpan> = []
    const tracer = makeTracer({ sampler: "parentbased_always_on", sampleRatio: 1 }, (s) => ended.push(s))
    const g = await newGateway({ tracer, noAuth: true })
    return async (path: string, headers: Record<string, string> = {}) => {
      ended.length = 0
      const response = await g.send("GET", path, { headers })
      const servers = () => ended.filter((s) => s.kind === "server")
      await waitFor(100, () => servers().length > 0)
      expect(servers().length).toBeLessThanOrEqual(1)
      return { response, span: servers()[0] }
    }
  }

  test("follows a remote parent and is named by its route", async () => {
    const get = await traced()
    const { response, span } = await get("/v1/models", {
      traceparent: `00-${PARENT}-${PARENT_SPAN}-01`,
      tracestate: "vendor=x"
    })
    expect(span).toMatchObject({
      name: "GET /v1/models",
      traceId: PARENT,
      remoteParent: true,
      traceState: "vendor=x",
      statusCode: StatusUnset
    })
    expect(Object.fromEntries(span!.attributes)).toMatchObject({
      "http.request.method": "GET",
      "http.route": "/v1/models",
      "http.response.status_code": 200,
      "localbase.request_id": response.headers.get("x-localbase-request-id")
    })
  })

  test("starts its own trace when the parent is malformed", async () => {
    const get = await traced()
    for (const [traceparent, followed] of [
      [`01-${PARENT}-${PARENT_SPAN}-01-extra`, true],
      [`ff-${PARENT}-${PARENT_SPAN}-01`, false],
      [`00-${PARENT}-${PARENT_SPAN}-01-extra`, false],
      [`00-${"0".repeat(32)}-${PARENT_SPAN}-01`, false],
      ["garbage", false]
    ] as const) {
      const { span } = await get("/v1/models", { traceparent })
      expect([traceparent, span?.remoteParent, span?.traceId === PARENT]).toEqual([traceparent, followed, followed])
    }
  })

  test.each([
    ["/v1/nope/a/b", "GET unmatched-route"],
    ["/app/api/_localbase/models", "GET /_localbase/models"],
    ["/app/strip-not-the-poll", "GET unmatched-route"],
    ["/app/strip", undefined]
  ])("of %s is %p", async (path, name) => {
    expect((await (await traced())(path)).span?.name).toBe(name)
  })
})

test.each([
  ["org%2Fm", "org/m"],
  ["a+b%20c", "a+b c"],
  ["%zz", undefined]
])("unescaping %s", (path, want) => {
  expect(pathUnescape(path)).toBe(want)
})

test.each([
  ["/_localbase/models/org%2Fm/unload", "/unload", "org/m"],
  ["/_localbase/models/bad%zz/unload", "/unload", ""]
])("the audit line names the model of %s", (path, suffix, want) => {
  expect(modelIdFromPath(path, suffix)).toBe(want)
})

test.each([
  ["EMFILE", true],
  ["ECONNABORTED", true],
  ["EBADF", false],
  [undefined, false]
])("the listener outlives an accept error %s: %p", (code, want) => {
  expect(temporaryAcceptError(Object.assign(new Error("accept"), code === undefined ? {} : { code }))).toBe(want)
})
