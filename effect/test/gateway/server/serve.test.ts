// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The request pipeline: noauth_test.go (what a --no-auth gateway refuses), options_test.go (OPTIONS
 * is refused before any handler; guard exempts no method), serve_order_test.go (what is logged, in
 * which order) and panic_test.go (a handler that dies).
 */
import { describe, expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import { HttpServerResponse } from "effect/http"
import { newGateway, raw } from "../gatewaytest.ts"
import { STT_MODEL } from "../gatewaytest.ts"
import { matrixBody } from "./matrix.ts"
import { targetHost } from "../../../src/gateway/listener.ts"

const REFUSED = "no_auth_request_refused"

describe("no-auth", () => {
  test("refuses foreign requests", async () => {
    const g = await newGateway({ noAuth: true })
    const self = `127.0.0.1:${g.listening.port}`
    const send = (method: string, path: string, host: string, headers: Record<string, string> = {}) =>
      raw(
        g.listening.port,
        method,
        path,
        { "Content-Type": "application/json", ...headers },
        "{}",
        host === "" ? self : host
      )
    const problems: Array<string> = []
    for (const path of [
      "/v1/chat/completions",
      "/app/api/v1/chat/completions",
      "/_localbase/runs/v1/chat/completions"
    ]) {
      for (const [name, host, headers] of [
        ["foreign Origin", "", { Origin: "https://evil.example" }],
        ["same host, other port", "", { Origin: "http://127.0.0.1:1" }],
        ["null Origin", "", { Origin: "null" }],
        ["cross-site fetch", "", { "Sec-Fetch-Site": "cross-site" }],
        ["same-site fetch", "", { "Sec-Fetch-Site": "same-site" }],
        ["rebinding Host", "evil.example", {}],
        ["rebinding Host and Origin", "evil.example", { Origin: "http://evil.example" }],
        ["LAN Host", "192.168.1.9:2273", {}],
        ["tunnel Host", "localbase.example.org", {}],
        ["X-Forwarded-For", "", { "X-Forwarded-For": "203.0.113.9" }],
        ["Forwarded", "", { Forwarded: "for=203.0.113.9" }],
        ["Cf-Connecting-Ip", "", { "Cf-Connecting-Ip": "203.0.113.9" }]
      ] as const) {
        const r = await send("POST", path, host, headers)
        if (r.status !== 403 || !r.body.includes(REFUSED)) problems.push(`${path} ${name}: ${r.status} ${r.body}`)
      }
      for (const [name, host, headers] of [
        ["a client that is not a browser", "", {}],
        ["its own page", "", { Origin: "http://" + self, "Sec-Fetch-Site": "same-origin" }],
        ["localhost", `localhost:${g.listening.port}`, {}],
        ["typed in the address bar", "", { "Sec-Fetch-Site": "none" }]
      ] as const) {
        const r = await send("POST", path, host, headers)
        if (r.status === 403 || r.body.includes(REFUSED)) problems.push(`${path} ${name}: ${r.status} ${r.body}`)
      }
    }
    expect(problems).toEqual([])
    // The Host rule covers every route; other sites may still link to a page.
    expect((await raw(g.listening.port, "GET", "/health", {}, "", "evil.example")).status).toBe(403)
    expect((await raw(g.listening.port, "GET", "/health", { "Sec-Fetch-Site": "cross-site" })).status).toBe(200)
  })

  test("the host an absolute-form target names is the request's host", async () => {
    // net/http takes r.Host from the target's URL, and the Host header only when that has none.
    const g = await newGateway({ noAuth: true })
    const port = g.listening.port
    const foreign = await raw(port, "GET", "http://evil.example/health", {}, "", `localhost:${port}`)
    expect(foreign.status).toBe(403)
    expect(foreign.body).toContain(REFUSED)
    const own = await raw(port, "GET", `http://localhost:${port}/health`, {}, "", "evil.example")
    expect(own.status).toBe(200)
  })

  test("targetHost", () => {
    expect(targetHost("GET", "/v1/models")).toBeUndefined()
    expect(targetHost("OPTIONS", "*")).toBeUndefined()
    expect(targetHost("GET", "http://evil.example/v1/models")).toBe("evil.example")
    expect(targetHost("GET", "http://user@evil.example:8080?x=1")).toBe("evil.example:8080")
    expect(targetHost("GET", "http:///path")).toBeUndefined()
    expect(targetHost("CONNECT", "evil.example:443")).toBe("evil.example:443")
  })

  test("allows in-process calls", async () => {
    const g = await newGateway({ noAuth: true })
    const res = await Effect.runPromise(g.server.call(undefined, "GET", "/v1/models", "", undefined))
    expect(res.status).toBe(200)
  })

  test("an authenticated gateway ignores the no-auth rules", async () => {
    const g = await newGateway()
    const key = await g.key("models:read")
    const r = await raw(
      g.listening.port,
      "GET",
      "/v1/models",
      { Authorization: "Bearer " + key, "X-Forwarded-For": "203.0.113.9" },
      "",
      "localbase.example.org"
    )
    expect(r.status).toBe(200)
    expect(r.body).not.toContain(REFUSED)
  })
})

describe("OPTIONS", () => {
  test("is refused before any handler", async () => {
    const g = await newGateway({ whole: true })
    const [body, ct] = matrixBody()
    for (const path of [
      "/v1/audio/transcriptions",
      "/v1/audio/translations",
      "/v1/models",
      "/v1/chat/completions",
      "/_localbase/models",
      "/_localbase/runs",
      "/_localbase/api-keys",
      "/no/such/route",
      "/health"
    ]) {
      const r = await raw(g.listening.port, "OPTIONS", path, { "Content-Type": ct }, body)
      expect(`OPTIONS ${path}: ${r.status}`).toBe(`OPTIONS ${path}: 403`)
    }
    expect(g.llm.snapshot().state).toBe("idle")
    expect((await raw(g.listening.port, "POST", "/v1/audio/transcriptions", { "Content-Type": ct }, body)).status).toBe(
      401
    )
    expect(STT_MODEL).not.toBe("")
  })

  test("guard exempts no method", async () => {
    const g = await newGateway()
    let reached = 0
    const guarded = g.server.guard(
      "",
      Effect.sync(() => {
        reached++
        return HttpServerResponse.empty()
      })
    )
    // Reached directly, past the pipeline's own OPTIONS refusal.
    g.server.mux.handle("/test/guarded", guarded)
    for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "TRACE", "CONNECT"]) {
      const r = await raw(g.listening.port, method, "/test/guarded")
      expect(`${method}: ${r.status}`).toBe(`${method}: 401`)
    }
    expect(reached).toBe(0)
  })
})

describe("what is logged", () => {
  const withTestRoutes = async () => {
    const g = await newGateway()
    g.server.mux.handle("/test/panic-for-log", Effect.die(new Error("boom")))
    g.server.mux.handle(
      "/test/panic-mid-stream",
      Effect.succeed(
        HttpServerResponse.stream(
          Stream.concat(Stream.make(new TextEncoder().encode('data: {"partial":true}\n\n')), Stream.die("boom")),
          { contentType: "text/event-stream" }
        )
      )
    )
    return g
  }

  test("a panic is logged before the request it answered", async () => {
    const g = await withTestRoutes()
    const r = await g.fetch("/test/panic-for-log")
    await r.text()
    expect(r.status).toBe(503)
    expect(r.headers.get("retry-after")).not.toBeNull()
    const events = g.logs.records.map((x) => `${String(x.ann["event"])} ${String(x.ann["http.status"] ?? "")}`)
    const panicAt = events.indexOf("http.panic ")
    expect(g.logs.records.find((x) => x.ann["event"] === "http.panic")?.ann["error"]).toBe("boom")
    const requestAt = events.indexOf("http.request 503")
    expect(panicAt).toBeGreaterThanOrEqual(0)
    expect(requestAt).toBeGreaterThan(panicAt)
  })

  test("a panic after the first byte resets the connection", async () => {
    const g = await withTestRoutes()
    const r = await g.fetch("/test/panic-mid-stream")
    expect(r.status).toBe(200)
    // A stream that died half way must not end cleanly, as if complete.
    const read = await r.text().then(
      () => "ended cleanly",
      () => "broken"
    )
    expect(read).toBe("broken")
  })

  test("a refused OPTIONS is logged under its route", async () => {
    const g = await newGateway()
    expect((await raw(g.listening.port, "OPTIONS", "/v1/models")).status).toBe(403)
    const line = g.logs.events("http.request").find((x) => x.ann["http.method"] === "OPTIONS")
    expect(line?.ann["http.path"]).toBe("/v1/models")
    expect(line?.ann["http.status"]).toBe(403)
  })

  test("a successful probe is not logged", async () => {
    const g = await newGateway()
    const key = await g.key("models:read")
    expect((await g.fetch("/health")).status).toBe(200)
    await (await g.fetch("/v1/models", { token: key })).text()
    const paths = g.logs.events("http.request").map((x) => x.ann["http.path"])
    expect(paths).toContain("/v1/models")
    expect(paths).not.toContain("/health")
  })
})
