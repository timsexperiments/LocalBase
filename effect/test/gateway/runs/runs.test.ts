// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/gateway/runs/runs_test.go, cursor_test.go, studio_test.go and shutdown_test.go: expiry, the
 * limits on active runs and output, the keep-alive, reading events, a media event stream, and runs
 * created while the gateway shuts down.
 */
import { afterEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { ACTIVE_PER_OWNER, RUN_COMPLETED, RUN_IN_PROGRESS } from "../../../src/gateway/runs/runs.ts"
import { Run, RunWriter } from "../../../src/gateway/runs/manager.ts"
import {
  chatBody,
  closeAll,
  content,
  flushed,
  newManager,
  newRunHarness,
  sleep,
  stubOptions,
  waitFor
} from "./harness.ts"

afterEach(closeAll)

describe("runs", () => {
  // A finished run is deleted with its checkpoint after its retention.
  test("expiry", async () => {
    const h = newRunHarness()
    const c = h.client
    const id = await c.start("fake:reply done")
    await c.waitStatus(id, "completed")
    await flushed(h.mgr)
    const dir = h.mgr.dir
    const fi = fs.statSync(join(dir, id + ".json"))
    const di = fs.statSync(dir)
    expect(fi.mode & 0o777).toBe(0o600)
    expect(di.mode & 0o777).toBe(0o700)
    h.mgr.now = () => Date.now() + 31 * 60_000
    const [, list] = await c.do("GET", "/_localbase/runs")
    expect(list["data"]).toEqual([])
    const [code] = await c.do("GET", "/_localbase/runs/" + id)
    expect(code).toBe(404)
    await flushed(h.mgr)
    expect(fs.existsSync(join(dir, id + ".json"))).toBe(false)
    expect(h.logs.some((l) => l.annotations["event"] === "run.expired")).toBe(true)
    // The startup sweep removes expired files too.
    fs.writeFileSync(
      join(dir, "run_00.json"),
      `{"id":"run_00","owner":"local","status":"completed","expiresAt":"2020-01-01T00:00:00Z"}`,
      { mode: 0o600 }
    )
    fs.writeFileSync(join(dir, "junk.json"), "x", { mode: 0o600 })
    const second = newManager(stubOptions(dir))
    await second.close()
    expect(fs.readdirSync(dir)).toEqual([])
  })

  // Per-principal active runs and buffered output are capped.
  test("limits", async () => {
    let cancelled = 0
    const h = newRunHarness({ onCancel: () => cancelled++ })
    const c = h.client
    const ids: Array<string> = []
    for (let i = 0; i < ACTIVE_PER_OWNER; i++) ids.push(await c.start("fake:slow 200"))
    const [code, m] = await c.do("POST", "/_localbase/runs/v1/chat/completions", chatBody("hi"))
    expect(code).toBe(429)
    expect((m["error"] as Record<string, unknown>)["code"]).toBe("too_many_runs")
    for (const id of ids) await c.do("POST", "/_localbase/runs/" + id + "/cancel")
    cancelled = 0
    h.mgr.maxOutput = 2000
    const id = await c.start("fake:slow 200")
    const failed = await c.waitStatus(id, "failed")
    expect(failed["reason"]).toBe("output_limit")
    expect(content(failed)).not.toBe("")
    // The backend is told to stop past the output cap.
    expect(await waitFor(5000, () => cancelled > 0)).toBe(true)
  })

  // A quiet run keeps its stream alive with comments, and the stream headers suit Cloudflare and Safari.
  test("keep-alive", async () => {
    const h = newRunHarness({ delayMs: 1500 }) // nothing to say for 1.5 s
    h.mgr.ping = 100
    const id = await h.client.start("fake:reply quiet")
    const { comments, headers } = await h.client.events(id)
    expect(comments).toBeGreaterThanOrEqual(5)
    expect(headers.get("cache-control")).toBe("no-store, no-transform")
    expect(headers.get("x-accel-buffering")).toBe("no")
    expect(headers.get("content-type")?.startsWith("text/event-stream")).toBe(true)
  })

  // Whatever cursor it is given, reading events leaves the run as it was (Go: the lock is released).
  test("eventsAfter takes any cursor", () => {
    const r = new Run()
    r.emit("status", "{}")
    expect(r.eventsAfter(-1).pending).toEqual([])
    expect(r.eventsAfter(0).pending.length).toBe(1)
    expect(r.eventsAfter(5).pending).toEqual([])
    r.emit("chunk", "{}")
    expect(r.eventsAfter(1).pending.map((e) => e.id)).toEqual([2])
  })

  // An event stream from a target other than chat is that target's result: it used to be parsed as
  // chat chunks, leaving a completed run with no result.
  test("a media event stream is its result", async () => {
    const { mgr, close } = newManager(stubOptions(""))
    try {
      const sse = 'data: {"type":"speech.audio.delta","audio":"AAAA"}\n\ndata: {"type":"speech.audio.done"}\n\n'
      const r = new Run({ id: "run_t", target: "/v1/audio/speech", status: RUN_IN_PROGRESS, owner: "local" })
      r.queuedSeen = true
      const rw = new RunWriter(mgr, r)
      rw.headers.set("content-type", "text/event-stream")
      rw.writeHeader(200)
      rw.write(new TextEncoder().encode(sse))
      mgr.finish(r, rw)
      expect(r.status).toBe(RUN_COMPLETED)
      expect(new TextDecoder().decode(r.result)).toBe(sse)
      expect(r.resultType).toBe("text/event-stream")
      expect(r.bytes).toBe(0)
    } finally {
      await close()
    }
  })
})

describe("shutdown", () => {
  // A run published just as the gateway shuts down must be stopped by it.
  test("a run created during shutdown is stopped", async () => {
    const h = newRunHarness()
    let shutdown = false
    h.mgr.afterPublish = () =>
      Effect.suspend(() => {
        shutdown = true
        return h.mgr.shutdown(50)
      })
    const [code, m] = await h.client.do("POST", "/_localbase/runs/v1/chat/completions", chatBody("fake:slow 5"))
    expect(shutdown).toBe(true)
    if (code !== 202) return // refused before the queue: nothing is left running
    const got = await h.client.waitStatus(String(m["id"]), "interrupted")
    expect(got["reason"]).toBe("gateway_restart")
  })

  // Shutdown waits for a run published before it, however early that run is.
  test("shutdown waits for a run just published", async () => {
    const h = newRunHarness()
    let finished = false
    let early = false
    let done: Promise<void> = Promise.resolve()
    h.mgr.afterPublish = () =>
      Effect.promise(async () => {
        done = Effect.runPromise(h.mgr.shutdown(30_000)).then(() => {
          finished = true
        })
        await sleep(200)
        early = finished
      })
    await h.client.do("POST", "/_localbase/runs/v1/chat/completions", chatBody("fake:slow 5"))
    await Promise.race([done, sleep(30_000)])
    expect(early).toBe(false)
    expect(finished).toBe(true)
  })
})
