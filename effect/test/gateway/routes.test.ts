// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The server span (internal/gateway/server.go's trace stage, span_test.go and trace_test.go): parented
 * by an incoming traceparent read with otlp's extract, as Go reads it, named by the route, and the
 * request's only server span.
 */
import { beforeAll, describe, expect, test } from "bun:test"
import { makeTracer, type RunSpan, StatusError, StatusUnset } from "../../src/otlp/trace.ts"
import { type Gateway, newGateway } from "./gatewaytest.ts"

const PARENT = "0af7651916cd43dd8448eb211c80319c"
const PARENT_SPAN = "b7ad6b7169203331"

const ended: Array<RunSpan> = []
let g: Gateway
let token: string
beforeAll(async () => {
  const tracer = makeTracer({ sampler: "parentbased_always_on", sampleRatio: 1 }, (s) => ended.push(s))
  g = await newGateway({ tracer })
  token = await g.key("models:read")
})

const get = async (path: string, headers: Record<string, string> = {}) => {
  ended.length = 0
  const r = await g.fetch(path, { headers, token })
  await r.text()
  // The span ends after the answer is written.
  for (let i = 0; i < 50 && ended.filter((x) => x.kind === "server").length === 0; i++) await Bun.sleep(5)
  const servers = ended.filter((x) => x.kind === "server")
  expect(servers.length).toBe(1)
  return { response: r, span: servers[0] as RunSpan }
}

describe("the server span", () => {
  test("a remote parent is followed, with its trace state", async () => {
    const { response, span } = await get("/v1/models", {
      traceparent: `00-${PARENT}-${PARENT_SPAN}-01`,
      tracestate: "vendor=x"
    })
    expect(response.status).toBe(200)
    expect(span.name).toBe("GET /v1/models")
    expect(span.traceId).toBe(PARENT)
    expect(span.remoteParent).toBe(true)
    expect(span.traceState).toBe("vendor=x")
    expect(span.attributes.get("http.request.method")).toBe("GET")
    expect(span.attributes.get("http.route")).toBe("/v1/models")
    expect(span.attributes.get("http.response.status_code")).toBe(200)
    expect(span.attributes.get("localbase.request_id")).toBe(response.headers.get("x-localbase-request-id"))
    expect(span.statusCode).toBe(StatusUnset)
  })

  // Go refuses these traceparents, so the request starts a trace of its own.
  test.each([
    [`ff-${PARENT}-${PARENT_SPAN}-01`],
    [`00-${PARENT}-${PARENT_SPAN}-01-extra`],
    [`00-${"0".repeat(32)}-${PARENT_SPAN}-01`],
    ["garbage"]
  ])("%s is not a parent", async (traceparent) => {
    const { span } = await get("/v1/models", { traceparent })
    expect(span.traceId).not.toBe(PARENT)
    expect(span.remoteParent).toBe(false)
    expect(span.parent._tag).toBe("None")
  })

  test("a later version's extra fields are allowed", async () => {
    const { span } = await get("/v1/models", { traceparent: `01-${PARENT}-${PARENT_SPAN}-01-extra` })
    expect(span.traceId).toBe(PARENT)
  })

  test("a path no route has is unmatched-route, with its family", async () => {
    const { span } = await get("/v1/nope/a/b")
    expect(span.name).toBe("GET unmatched-route")
    expect(span.attributes.get("localbase.route.family")).toBe("/v1/*")
  })

  test("the UI's poll path makes no span", async () => {
    ended.length = 0
    const r = await g.fetch("/app/strip")
    await r.text()
    await Bun.sleep(20)
    expect(ended.filter((x) => x.kind === "server").length).toBe(0)
  })

  test("a 5xx marks the span failed", async () => {
    g.server.stopping()
    try {
      const { span } = await get("/health")
      expect(span.statusCode).toBe(StatusError)
      expect(span.attributes.get("http.response.status_code")).toBe(503)
    } finally {
      g.server.stoppingFlag = false
    }
  })
})

// serve_span_test.go, serve_trace_test.go: through a --no-auth gateway, as Go's are.
describe("the server span, without authentication", () => {
  const spans: Array<RunSpan> = []
  let n: Gateway
  beforeAll(async () => {
    const tracer = makeTracer({ sampler: "parentbased_always_on", sampleRatio: 1 }, (s) => spans.push(s))
    n = await newGateway({ tracer, noAuth: true })
  })
  const serverSpans = async (path: string) => {
    spans.length = 0
    await (await n.fetch(path)).text()
    for (let i = 0; i < 50 && spans.filter((x) => x.kind === "server").length === 0; i++) await Bun.sleep(5)
    await Bun.sleep(10)
    return spans.filter((x) => x.kind === "server")
  }

  // A request the browser layer forwards (/app/api) is named for the route it reached.
  test("a forwarded request's span is named for the route it reached", async () => {
    const got = await serverSpans("/app/api/_localbase/models")
    expect(got.map((s) => s.name)).toEqual(["GET /_localbase/models"])
    expect(got[0]?.attributes.get("http.route")).toBe("/_localbase/models")
  })

  // The poll has none; the same request to a path beside it does, so the test can tell.
  test("a path beside the page poll has a span", async () => {
    expect((await serverSpans("/app/strip")).length).toBe(0)
    expect((await serverSpans("/app/strip-not-the-poll")).length).toBe(1)
  })
})
