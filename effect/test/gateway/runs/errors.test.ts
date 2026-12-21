// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/gateway/runs/error_event_test.go and list_error_test.go: a run's error, as its read, its list entry and its event stream give it. */
import { afterEach, describe, expect, test } from "bun:test"
import { boundedText, redactUrlCredentials } from "../../../src/obs/event.ts"
import { marshalGo } from "../../../src/obs/json.ts"
import {
  CODE_MEMORY_FULL,
  listError,
  MAX_LIST_ERROR_TEXT,
  RUN_EVENT_HELD_FOR,
  RUN_FAILED
} from "../../../src/gateway/runs/runs.ts"
import { closeAll, type Json, newRunHarness, type RunClient, streamErr } from "./harness.ts"

afterEach(closeAll)

const runes = (s: string) => Array.from(s).length
const bytes = (s: string) => Buffer.byteLength(s, "utf8")

/** errorEvent: the data of the run's one error event, read from its event stream once the run ends. */
const errorEvent = async (c: RunClient, id: string): Promise<Json> => {
  const { events } = await c.events(id)
  const found = events.filter((e) => e.name === "error").map((e) => JSON.parse(e.data) as Json)
  expect(found.length).toBe(1)
  return found[0] ?? {}
}

/** listEntry: the run with this id in the run list. */
const listEntry = async (c: RunClient, id: string): Promise<Json> => {
  const [code, body] = await c.do("GET", "/_localbase/runs")
  expect(code).toBe(200)
  const item = (body["data"] as Array<Json>).find((d) => d["id"] === id)
  if (item === undefined) throw new Error(`${id} isn't in the list: ${JSON.stringify(body)}`)
  return item
}

const LONG = "Bearer sk-abcdefghijklmnopqrstuvwxyz0123456789 " + "x".repeat(5000)

describe("error events", () => {
  // A backend's error event reaches a run's event stream as the run's read gives it.
  test("a run's error event is the bounded error", async () => {
    const h = newRunHarness()
    const c = h.client
    const id = await c.start(
      streamErr(
        `{"error":{"code":400,"type":"exceed_context_size_error","message":"${LONG}","n_prompt_tokens":5000,"n_ctx":4096,"param":7}}`
      )
    )
    const own = await c.waitStatus(id, "failed")
    const data = await errorEvent(c, id)
    expect(Object.keys(data)).toEqual(["error"])
    const ev = data["error"] as Json
    const read = own["error"] as Json
    const msg = String(ev["message"])
    expect(runes(msg)).toBeLessThanOrEqual(MAX_LIST_ERROR_TEXT)
    expect(msg).not.toContain("sk-abcdefghij")
    expect(ev["code"]).toBe(400)
    expect(ev["type"]).toBe("exceed_context_size_error")
    expect(Object.keys(ev).length).toBe(3)
    expect(ev).toEqual(read)
  })

  // A streamed error with nothing LocalBase keeps says why in the event too.
  test("a run's error event with nothing to keep says why", async () => {
    const h = newRunHarness()
    const id = await h.client.start(streamErr(`{"error":{"detail":"x"}}`))
    await h.client.waitStatus(id, "failed")
    const ev = (await errorEvent(h.client, id))["error"] as Json
    expect(ev["code"]).toBe("upstream_error")
    expect(ev["message"]).toBe("The run ended without a result.")
  })

  // An oversized backend error event adds only the bounded envelope to what the run holds.
  test("an oversized error event holds only the bounded envelope", async () => {
    const h = newRunHarness()
    const huge = "x".repeat(200 << 10)
    const id = await h.client.start(
      streamErr(`{"error":{"code":400,"type":"exceed_context_size_error","message":"${huge}","detail":"${huge}"}}`)
    )
    await h.client.waitStatus(id, "failed")
    const r = h.mgr.runs.get(id)
    if (r === undefined) throw new Error("no run")
    const events = r.eventList.filter((e) => e.name === "error").reduce((n, e) => n + bytes(e.data), 0)
    const envelope = marshalGo({ error: r.error })
    expect(events).toBe(bytes(envelope))
    // What a run holds besides its error is its output: here only the stream's first chunk.
    expect(r.held).toBe(bytes(envelope) + 2 * r.bytes + RUN_EVENT_HELD_FOR)
    expect(r.held).toBeLessThanOrEqual(4 << 10)
    expect(h.mgr.held).toBeLessThanOrEqual(4 << 10)
    expect(runes(String(r.error?.["message"]))).toBeLessThanOrEqual(MAX_LIST_ERROR_TEXT)
    expect(r.error?.["detail"]).toBeUndefined()
  })
})

describe("the run list's errors", () => {
  // A run the memory limit stopped says why in the list too, with the same error as its own read.
  test("the run list gives a stopped run's error", async () => {
    const h = newRunHarness()
    const c = h.client
    const done = await c.start("hello")
    await c.waitStatus(done, "completed")
    h.mgr.maxHeldTotal = h.mgr.held + 1 // Full, with a finished run holding it.
    const stopped = await c.start("fake:slow 200")
    const own = await c.waitStatus(stopped, "failed")
    const want = own["error"] as Json
    expect(want["code"]).toBe(CODE_MEMORY_FULL)
    const got = (await listEntry(c, stopped))["error"] as Json
    for (const k of ["type", "code", "message", "heldBytes", "limitBytes", "finishedBytes", "oldestExpiresAt"]) {
      expect(got[k]).toEqual(want[k])
    }
    expect("error" in (await listEntry(c, done))).toBe(false)
  })

  // Each entry keeps only an error's own fields, with every text bounded and redacted.
  test("the run list bounds an error", () => {
    const got = listError({
      type: "server_error",
      code: "upstream_error",
      message: LONG,
      param: "messages",
      heldBytes: 5,
      detail: { huge: "y".repeat(5000) },
      whatever: "z".repeat(5000)
    })
    const msg = String(got?.["message"])
    expect(runes(msg)).toBeLessThanOrEqual(MAX_LIST_ERROR_TEXT)
    expect(msg.endsWith("…")).toBe(true)
    expect(msg).not.toContain("sk-abcdefghij")
    expect(got).toMatchObject({ type: "server_error", code: "upstream_error", param: "messages", heldBytes: 5 })
    expect(got?.["detail"]).toBeUndefined()
    expect(got?.["whatever"]).toBeUndefined()
    expect(listError(undefined)).toBeUndefined()
  })

  // A run's own read bounds its error the same way, so the read and the list agree exactly.
  test("a run's own read bounds its error", async () => {
    const h = newRunHarness()
    const c = h.client
    const id = await c.start("hello")
    await c.waitStatus(id, "completed")
    const r = h.mgr.runs.get(id)
    if (r === undefined) throw new Error("no run")
    r.status = RUN_FAILED
    r.error = { type: "server_error", code: "upstream_error", message: LONG, detail: { prompt: "y".repeat(5000) } }
    const own = (await c.get(id))["error"] as Json
    const msg = String(own["message"])
    expect(runes(msg)).toBeLessThanOrEqual(MAX_LIST_ERROR_TEXT)
    expect(msg).not.toContain("sk-abcdefghij")
    expect(own["detail"]).toBeUndefined()
    expect((await listEntry(c, id))["error"]).toEqual(own)
  })

  // Each field is kept only as its own kind, so a backend's error can't break the schema.
  test("the run error keeps each field as its own kind", () => {
    let got = listError({
      type: 5,
      message: 5,
      param: true,
      oldestExpiresAt: 1.0,
      heldBytes: 1.5,
      limitBytes: "7",
      finishedBytes: true,
      code: 1.5
    })
    expect(got).toEqual({ type: "server_error", code: "upstream_error", message: "The run ended without a result." })
    const want = {
      type: "t",
      message: "m",
      param: "p",
      oldestExpiresAt: "2026-11-12T00:00:00Z",
      heldBytes: 1 << 20,
      limitBytes: 2 << 20,
      finishedBytes: 3,
      code: 400
    }
    expect(listError({ ...want })).toEqual(want)
    const cases: Array<[string, unknown]> = [
      ["type", 5],
      ["message", 5.0],
      ["param", false],
      ["oldestExpiresAt", 1],
      ["heldBytes", 1.5],
      ["limitBytes", "7"],
      ["finishedBytes", true],
      ["code", 1.5],
      ["code", true],
      ["code", {}]
    ]
    for (const [field, value] of cases) {
      got =
        field === "type" || field === "message"
          ? listError({ param: "p", [field]: value })
          : listError({ type: "t", message: "m", [field]: value })
      expect(got !== undefined && field in got).toBe(false)
    }
    expect(listError({ code: "x" })).toEqual({ code: "x" })
  })

  // An error with nothing to keep says the run ended without a result, so a failed run always says why.
  test.each([[{}], [{ detail: "x" }], [{ error: { message: "nested" } }]])("%p says why", (e) => {
    expect(listError(e)).toEqual({
      type: "server_error",
      code: "upstream_error",
      message: "The run ended without a result."
    })
  })

  // A backend's error event in the stream, as llama-server sends it: code is a number.
  test("a streamed backend error comes out in its own kinds", async () => {
    const h = newRunHarness()
    const c = h.client
    const id = await c.start(
      streamErr(
        `{"error":{"code":400,"type":"exceed_context_size_error","message":"the request exceeds the available context size","n_prompt_tokens":5000,"n_ctx":4096,"param":7}}`
      )
    )
    const own = await c.waitStatus(id, "failed")
    const want = {
      type: "exceed_context_size_error",
      code: 400,
      message: "the request exceeds the available context size"
    }
    expect(own["error"]).toEqual(want)
    expect((await listEntry(c, id))["error"]).toEqual(want)
  })

  // A streamed error with nothing LocalBase keeps still says why the run failed, in the list and the read.
  test("a streamed error with nothing to keep says why", async () => {
    const h = newRunHarness()
    const c = h.client
    const id = await c.start(streamErr(`{"error":{"detail":"x"}}`))
    const own = await c.waitStatus(id, "failed")
    for (const got of [own["error"], (await listEntry(c, id))["error"]] as Array<Json>) {
      expect(got["code"]).toBe("upstream_error")
      expect(got["message"]).toBe("The run ended without a result.")
    }
  })
})

describe("bounding a backend's long error", () => {
  // obs.BoundedText's URL credential rule, as RE2 runs it: linear, and the same matches as the pattern.
  test("URL credentials are redacted in linear time, as the pattern matches them", () => {
    const re = /([a-z][a-z0-9+.-]*:\/\/)[^@\t\n\f\r /]+@/giu
    const alphabet = ["a", "B", "1", "+", ".", "-", ":", "/", "@", " ", "\n", "x", "://", "ſ", "K", "é", "😀"]
    let seed = 5
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % n
    }
    for (let i = 0; i < 20_000; i++) {
      let s = ""
      for (let k = rnd(16); k > 0; k--) s += alphabet[rnd(alphabet.length)]
      expect(redactUrlCredentials(s)).toBe(s.replace(re, "$1[REDACTED]@"))
    }
    expect(redactUrlCredentials("see https://user:pw@host/x and ftp://a@b")).toBe(
      "see https://[REDACTED]@host/x and ftp://[REDACTED]@b"
    )
    for (const s of ["x".repeat(400 << 10), "x".repeat(400 << 10) + "://"]) {
      const started = performance.now()
      boundedText(s, MAX_LIST_ERROR_TEXT)
      expect(performance.now() - started).toBeLessThan(1000)
    }
  })
})
