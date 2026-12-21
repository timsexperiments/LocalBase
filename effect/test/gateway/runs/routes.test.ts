// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What internal/gateway's runs tests (runs_test.go, runs_cursor_test.go, runs_lab_test.go,
 * runs_max_duration_test.go, runs_trace_test.go) check of the run manager, against the stub: resuming
 * events, bad cursors, stopping and dismissing, ownership, refusals, a restart, memory pressure, logs,
 * the maximum duration, media results, the methods each path takes, and the run's span. Those that
 * need a whole gateway (scopes, the queue, admission) are the gateway unit's.
 */
import { afterEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { HttpServerRequest } from "effect/http"
import { makeTracer, type RunSpan, StatusError } from "../../../src/otlp/trace.ts"
import {
  CHAT_MODEL,
  chatBody,
  closeAll,
  content,
  flushed,
  type Json,
  newRunHarness,
  REQUEST_ID,
  type RunEventSeen,
  tempDir,
  waitFor,
  wordsOf
} from "./harness.ts"

afterEach(closeAll)

const chunks = (evs: ReadonlyArray<RunEventSeen> | undefined) => (evs ?? []).filter((e) => e.name === "chunk").length

const chunkText = (evs: ReadonlyArray<RunEventSeen>) =>
  evs
    .filter((e) => e.name === "chunk")
    .map((e) => {
      const c = JSON.parse(e.data) as { choices?: Array<{ delta?: { content?: string } }> } // the stub's chunks
      return c.choices?.[0]?.delta?.content ?? ""
    })
    .join("")

const code = (m: Json) => (m["error"] as Json | undefined)?.["code"]

describe("run routes", () => {
  // A returning page replays exactly what it missed, then follows live.
  test("events resume", async () => {
    const { client: c } = newRunHarness()
    const id = await c.start("fake:slow 20")
    let first: Array<RunEventSeen> = []
    first = (await c.events(id, {}, "", (e) => chunks(e) >= 5)).events
    const last = first[first.length - 1]?.id ?? 0
    const rest = (await c.events(id, { "Last-Event-ID": String(last) })).events
    rest.forEach((e, i) => expect(e.id).toBe(last + 1 + i))
    expect(rest[rest.length - 1]?.name).toBe("end")
    expect(chunkText(first) + chunkText(rest)).toBe(wordsOf(20))
    // ?after= replays the same way; after=0 is everything.
    const all = (await c.events(id, {}, "?after=0")).events
    expect(all.length).toBe(last + rest.length)
    expect(all[0]?.id).toBe(1)
    expect(chunkText(all)).toBe(wordsOf(20))
    expect((await c.events(id, {}, "?after=" + last)).events.length).toBe(rest.length)
    // The first events say the run is queued, then in progress.
    expect(all.slice(0, 2).map((e) => e.data)).toEqual([`{"status":"queued"}`, `{"status":"in_progress"}`])
  })

  // A bad cursor is the caller's mistake, answered before the stream starts, and the run is not harmed.
  test("a bad cursor", async () => {
    const { client: c } = newRunHarness()
    const id = await c.start("fake:slow 3")
    for (const [query, header] of [
      ["?after=-1", ""],
      ["", "-1"],
      ["?after=x", ""],
      ["", "x"],
      ["?after=99999999999999999999", ""]
    ] as const) {
      const [status, m] = await c.do(
        "GET",
        "/_localbase/runs/" + id + "/events" + query,
        "",
        header === "" ? {} : { "Last-Event-ID": header }
      )
      expect(status).toBe(400)
      expect(code(m)).toBe("invalid_event_cursor")
    }
    expect(content(await c.waitStatus(id, "completed"))).toBe(wordsOf(3))
  })

  // Stop cancels upstream and keeps the partial output; dismiss deletes it.
  test("cancel and dismiss", async () => {
    let cancelled = 0
    const h = newRunHarness({ onCancel: () => cancelled++ })
    const c = h.client
    const id = await c.start("fake:slow 200")
    await c.events(id, {}, "", (e) => chunks(e) >= 4) // the role, then w1 w2 w3
    const [status, m] = await c.do("POST", "/_localbase/runs/" + id + "/cancel")
    expect(status).toBe(200)
    expect([m["status"], m["reason"]]).toEqual(["cancelled", "stopped"])
    expect(content(m).startsWith("w1 w2 w3 ")).toBe(true)
    expect(await waitFor(5000, () => cancelled > 0)).toBe(true)
    expect((await c.get(id))["status"]).toBe("cancelled")
    await flushed(h.mgr)
    const file = join(h.mgr.dir, id + ".json")
    expect(fs.existsSync(file)).toBe(true)
    expect((await c.do("DELETE", "/_localbase/runs/" + id))[0]).toBe(200)
    await flushed(h.mgr)
    const [gone, body] = await c.do("GET", "/_localbase/runs/" + id)
    expect(gone).toBe(404)
    expect(code(body)).toBe("run_not_found")
    expect(fs.existsSync(file)).toBe(false)
  })

  // Runs are owner-bound: another principal sees no run at all.
  test("ownership", async () => {
    const { client: c } = newRunHarness(
      {},
      { owner: Effect.map(HttpServerRequest.HttpServerRequest, (r) => r.headers["x-owner"] ?? "") }
    )
    const as = (who: string) => ({ "x-owner": who })
    const [created, run] = await c.do("POST", "/_localbase/runs/v1/chat/completions", chatBody("fake:slow 40"), as("a"))
    expect(created).toBe(202)
    const id = String(run["id"])
    for (const [method, suffix] of [
      ["GET", ""],
      ["GET", "/events"],
      ["POST", "/cancel"],
      ["DELETE", ""],
      ["GET", "/result"]
    ] as const) {
      const [status, m] = await c.do(method, "/_localbase/runs/" + id + suffix, "", as("b"))
      expect(status).toBe(404)
      expect(code(m)).toBe("run_not_found")
    }
    expect((await c.do("GET", "/_localbase/runs", "", as("b")))[1]["data"]).toEqual([])
    expect(((await c.do("GET", "/_localbase/runs", "", as("a")))[1]["data"] as Array<Json>).length).toBe(1)
    expect(
      await waitFor(
        10_000,
        async () => (await c.do("GET", "/_localbase/runs/" + id, "", as("a")))[1]["status"] === "completed"
      )
    ).toBe(true)
  })

  // A request /v1 refuses before the queue is refused the same way, and no run exists.
  test("validation is synchronous", async () => {
    const { client: c } = newRunHarness()
    for (const [body, want] of [
      [`{"messages":[]}`, 400],
      [`{"model":"nope","messages":[{"role":"user","content":"x"}]}`, 404],
      ["not json", 400]
    ] as const) {
      const [status, m] = await c.do("POST", "/_localbase/runs/v1/chat/completions", body)
      expect(status).toBe(want)
      expect(m["error"]).toBeDefined()
    }
    const [status, m] = await c.do("POST", "/_localbase/runs/v1/embeddings", "{}")
    expect(status).toBe(404)
    expect(code(m)).toBe("route_disabled")
    expect((await c.do("GET", "/_localbase/runs"))[1]["data"]).toEqual([])
  })

  // Each path takes its own methods, and says which.
  test("methods", async () => {
    const { client: c } = newRunHarness()
    const id = await c.start("hello")
    await c.waitStatus(id, "completed")
    for (const [method, path, allow] of [
      ["PUT", "/_localbase/runs/" + id, "GET, DELETE"],
      ["GET", "/_localbase/runs/" + id + "/cancel", "POST"],
      ["POST", "/_localbase/runs/" + id + "/result", "GET"],
      ["POST", "/_localbase/runs/" + id + "/events", "GET"],
      ["GET", "/_localbase/runs/v1/chat/completions", "POST"]
    ] as const) {
      const r = await fetch(c.base + path, { method })
      expect(r.status).toBe(405)
      expect(r.headers.get("allow")).toBe(allow)
      expect(code((await r.json()) as Json)).toBe("method_not_allowed")
    }
    const [status, m] = await c.do("GET", "/_localbase/runs/" + id + "/nothing")
    expect(status).toBe(404)
    expect(code(m)).toBe("run_not_found")
  })

  // A restart reports the run interrupted with the checkpointed partial text; continuing is the page's.
  test("a restart interrupts a run", async () => {
    const dir = join(tempDir(), "runs")
    const a = newRunHarness({}, {}, dir)
    const id = await a.client.start("fake:slow 200")
    await a.client.events(id, {}, "", (e) => chunks(e) >= 25) // > 1 s: a checkpoint holds output

    await flushed(a.mgr)
    // A crash: a new gateway starts on the root while the old record says in_progress.
    const b = newRunHarness({}, {}, dir)
    const m = await b.client.get(id)
    expect([m["status"], m["reason"], m["resumable"]]).toEqual(["interrupted", "gateway_restart", false])
    expect(content(m).startsWith("w1 w2 w3 ")).toBe(true)
    expect((m["continuation"] as Json)["by"]).toBe("client")
    const evs = (await b.client.events(id)).events
    expect(evs.map((e) => e.name)).toEqual(["snapshot", "end"])
    expect(evs[0]?.data).toContain(`"content":"w1 w2`)
    // A page resuming from before the restart still learns the outcome, numbered after the checkpointed events.
    for (const [headers, query] of [
      [{ "Last-Event-ID": "52" }, ""],
      [{}, "?after=100000"],
      [{ "Last-Event-ID": "1" }, ""]
    ] as const) {
      const got = (await b.client.events(id, headers, query)).events
      expect(got.map((e) => [e.name, e.id])).toEqual(evs.map((e) => [e.name, e.id]))
    }
    expect(evs[0]?.id).toBeGreaterThanOrEqual(2)
    expect(m["lastEventId"]).toBe(evs[1]?.id)

    // A graceful stop interrupts the live run.
    await Effect.runPromise(a.mgr.shutdown(5000))
    const stopped = await a.client.get(id)
    expect([stopped["status"], stopped["reason"]]).toEqual(["interrupted", "gateway_restart"])
    expect(content(stopped)).not.toBe("")
    expect((await a.client.do("POST", "/_localbase/runs/v1/chat/completions", chatBody("hi")))[0]).toBe(503)
  })

  // A critical-memory stop mid-run is reported as such.
  test("memory pressure", async () => {
    const { client: c } = newRunHarness()
    const m = await c.waitStatus(await c.start("fake:emergency"), "interrupted")
    expect(m["reason"]).toBe("memory_pressure")
    expect(content(m)).not.toBe("")
  })

  // Lifecycle events carry ids, never content.
  test("logs", async () => {
    const h = newRunHarness()
    const c = h.client
    const id = await c.start("fake:reply secretOutputText42")
    const m = await c.waitStatus(id, "completed")
    expect(content(m)).toBe("secretOutputText42")
    expect(m["requestId"]).toBe(REQUEST_ID)
    await c.do("DELETE", "/_localbase/runs/" + id)
    const events = h.logs.map((l) => l.annotations["event"])
    for (const ev of ["run.started", "run.completed", "run.dismissed"]) expect(events).toContain(ev)
    const completed = h.logs.find((l) => l.annotations["event"] === "run.completed")
    expect(completed?.message).toBe("Run completed.")
    expect(completed?.annotations).toMatchObject({
      category: "run",
      run_id: id,
      request_id: REQUEST_ID,
      status: "completed",
      owner: "local",
      target: "/v1/chat/completions"
    })
    expect(typeof completed?.annotations["duration_ms"]).toBe("number")
    expect(JSON.stringify(h.logs)).not.toContain("secretOutputText42")
  })

  // The request id is the inner request's from the queue on, as Go reads the header the middleware set
  // first: the 202, its checkpoint and run.started carry it.
  test("the 202 has the request id", async () => {
    const h = newRunHarness()
    const [status, m] = await h.client.do("POST", "/_localbase/runs/v1/chat/completions", chatBody("fake:slow 20"))
    expect(status).toBe(202)
    expect(m["requestId"]).toBe(REQUEST_ID)
    const started = h.logs.find((l) => l.annotations["event"] === "run.started")
    expect(started?.annotations["request_id"]).toBe(REQUEST_ID)
  })

  // The inner request goes to the target whatever the caller's Host says (Go: http.NewRequest with the
  // target, inner.Host = req.Host); a Host that is no URL's still starts a run that ends.
  test("the caller's Host doesn't steer the inner request", async () => {
    const seen: Array<{ host: string; url: string }> = []
    const h = newRunHarness({ onChat: (s) => seen.push(s) })
    for (const host of ["evil/_localbase/admin?", "x#", "[::1", "a b"]) {
      const r = await fetch(h.base + "/_localbase/runs/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", host },
        body: chatBody("fake:reply ok")
      })
      const m = (await r.json()) as Json // the run's JSON
      expect(r.status).toBe(202)
      await h.client.waitStatus(String(m["id"]), "completed")
      expect(seen.at(-1)).toMatchObject({ host, url: "/v1/chat/completions" })
    }
  })

  // Numbers reach /v1 as the client wrote them (Go decodes with UseNumber and marshals json.Number).
  test("a chat body's numbers pass through as written", async () => {
    const bodies: Array<string> = []
    const h = newRunHarness({ onChat: (s) => bodies.push(s.body) })
    const body =
      `{"model":"${CHAT_MODEL}","messages":[{"role":"user","content":"fake:reply 1.0 \\"2\\""}],` +
      `"seed":12345678901234567890,"temperature":1.0,"top_p":1e400,"n":-0,"x":[1E+5,0.50],"<":"&"}`
    const [status] = await h.client.do("POST", "/_localbase/runs/v1/chat/completions", body)
    expect(status).toBe(202)
    expect(bodies[0]).toBe(
      `{"\\u003c":"\\u0026","messages":[{"content":"fake:reply 1.0 \\"2\\"","role":"user"}],"model":"${CHAT_MODEL}","n":-0,` +
        `"seed":12345678901234567890,"stream":true,"stream_options":{"include_usage":true},"temperature":1.0,` +
        `"top_p":1e400,"x":[1E+5,0.50]}`
    )
  })

  // A run that outlasts its maximum duration is interrupted, and says how a client continues.
  test("max duration", async () => {
    const { client: c } = newRunHarness({}, { maxDuration: 200 })
    const m = await c.waitStatus(await c.start("fake:slow 200"), "interrupted")
    expect(m["reason"]).toBe("max_duration")
    expect(m["continuation"]).toBeDefined()
    expect(m["endedAt"]).not.toBeNull()
  })

  // A media run keeps its result in memory, for one fetch route; a restart loses it, and says so.
  test("an image run", async () => {
    const dir = join(tempDir(), "runs")
    const { client: c, mgr } = newRunHarness({}, {}, dir)
    const [status, created] = await c.do(
      "POST",
      "/_localbase/runs/v1/images/generations",
      `{"prompt":"a lighthouse fake:slow-image"}`
    )
    expect(status).toBe(202)
    expect(created["label"]).toBe("Image")
    const id = String(created["id"])
    const [early, e] = await c.do("GET", "/_localbase/runs/" + id + "/result")
    expect(early).toBe(409)
    expect(code(e)).toBe("run_result_unavailable")
    const m = await c.waitStatus(id, "completed")
    expect(m["result"]).toEqual({
      contentType: "application/json",
      bytes: 50,
      url: "/_localbase/runs/" + id + "/result"
    })
    expect(m["output"]).toBeUndefined()
    const r = await fetch(c.base + "/_localbase/runs/" + id + "/result")
    expect(r.status).toBe(200)
    expect(r.headers.get("cache-control")).toBe("no-store")
    expect(await r.text()).toContain(`"b64_json"`)
    // The checkpoint never holds the media result.
    await flushed(mgr)
    const cp = fs.readFileSync(join(dir, id + ".json"), "utf8")
    expect(cp).not.toContain("b64_json")
    const after = await newRunHarness({}, {}, dir).client.get(id)
    expect([after["status"], after["reason"], after["result"]]).toEqual(["interrupted", "gateway_restart", undefined])
  })

  // Stop on an image run cancels the backend request.
  test("an image run's cancel", async () => {
    let cancelled = 0
    const { client: c } = newRunHarness({ onCancel: () => cancelled++ })
    const [, m] = await c.do("POST", "/_localbase/runs/v1/images/generations", `{"prompt":"fake:slow-image"}`)
    const id = String(m["id"])
    await c.waitStatus(id, "in_progress")
    const [status, stopped] = await c.do("POST", "/_localbase/runs/" + id + "/cancel")
    expect(status).toBe(200)
    expect(stopped["status"]).toBe("cancelled")
    expect(await waitFor(5000, () => cancelled > 0)).toBe(true)
  })

  // A run is traced: its span, localbase.run, under the request that created it.
  test("a run is traced", async () => {
    const ended: Array<RunSpan> = []
    const tracer = makeTracer({ sampler: "parentbased_always_on", sampleRatio: 1 }, (s) => ended.push(s))
    const { client: c } = newRunHarness({}, {}, join(tempDir(), "runs"), tracer)
    const id = await c.start("fake:reply traced")
    await c.waitStatus(id, "completed")
    const failed = await c.start(`fake:streamerr {\\"error\\":{\\"message\\":\\"no\\"}}`)
    await c.waitStatus(failed, "failed")
    expect(await waitFor(2000, () => ended.filter((s) => s.name === "localbase.run").length === 2)).toBe(true)
    const [ok, bad] = ended.filter((s) => s.name === "localbase.run")
    expect(ok?.kind).toBe("internal")
    expect(ok?.attributes.get("localbase.run.id")).toBe(id)
    expect(ok?.attributes.get("localbase.run.target")).toBe("/v1/chat/completions")
    expect(ok?.attributes.get("localbase.run.status")).toBe("completed")
    expect(bad?.attributes.get("localbase.run.status")).toBe("failed")
    expect(bad?.statusCode).toBe(StatusError)
  })
})
