// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A stored event: which lines the reader keeps, what is redacted as one is made, and what a shared bundle holds. */
import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import { diagnosticsEvent } from "../../src/obs/diagnostics.ts"
import { attribute, boundedText, canonicalRoute, REDACTED } from "../../src/obs/event.ts"
import { buildEvent, Group, LevelError, LevelInfo } from "../../src/obs/handler.ts"
import { fixed1, human, matches, parseEvent } from "../../src/obs/read.ts"
import { marshalSorted } from "../../src/shared/json.ts"

const EVENT = {
  schemaVersion: 2,
  id: "0b7c4a62-0f3b-4f6f-9d0e-6a8a1d2c3e4f",
  timestamp: "2026-10-20T10:00:00.000Z",
  severity: "info",
  eventName: "gateway.request",
  category: "http",
  component: "gateway",
  runtime: "gateway",
  message: "Request served."
}
const TRACE = { traceId: "ab".repeat(16), spanId: "cd".repeat(8) }
const HTTP = { method: "POST", path: "/v1/chat/completions", status: 200, durationMs: 12.5 }

const numbered = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]))
const stored = (changes: object) => JSON.stringify({ ...EVENT, ...changes })

describe("the reader keeps an event", () => {
  test.each<[object]>([
    [{}],
    [{ message: "x".repeat(2048) }],
    [{ id: "00000000-0000-0000-0000-000000000000" }],
    [{ timestamp: "2026-10-20T10:00:00+02:00" }],
    [{ timestamp: "2026-10-20T10:00Z" }],
    [{ requestId: "req-1:a.b_c" }],
    [{ trace: TRACE }],
    [{ http: HTTP }],
    [{ http: { ...HTTP, path: "/app/api/v1/models" } }],
    [{ error: { type: "Error", message: "failed", code: "E1" } }],
    [{ attributes: numbered(32) }]
  ])("with %p", (changes) => {
    expect(parseEvent(stored(changes))?.raw).toBe(stored(changes))
  })
})

describe("the reader drops a line", () => {
  test.each<[object]>([
    [{ schemaVersion: 1 }],
    [{ message: undefined }],
    [{ message: "" }],
    [{ message: "x".repeat(2049) }],
    [{ eventName: "Bad.Name" }],
    [{ component: "Gateway" }],
    [{ severity: "fatal" }],
    [{ category: "other" }],
    [{ runtime: "kokoro" }],
    [{ id: "not-a-uuid" }],
    [{ timestamp: "2026-10-20 10:00:00" }],
    [{ timestamp: "2026-13-20T10:00:00Z" }],
    [{ requestId: "bad id" }],
    [{ trace: { ...TRACE, traceId: "0".repeat(32) } }],
    [{ trace: { ...TRACE, traceId: TRACE.traceId.toUpperCase() } }],
    [{ http: { ...HTTP, path: "/v1/other" } }],
    [{ http: { ...HTTP, method: "TRACE" } }],
    [{ http: { ...HTTP, status: 200.5 } }],
    [{ http: { ...HTTP, durationMs: 3_600_001 } }],
    [{ http: { ...HTTP, extra: 1 } }],
    [{ error: { type: "", message: "failed" } }],
    [{ error: { type: "Error", message: "failed", code: "" } }],
    [{ attributes: { Model: "x" } }],
    [{ attributes: { model: { nested: true } } }],
    [{ attributes: { model: "y".repeat(513) } }],
    [{ attributes: numbered(33) }],
    [{ extra: true }]
  ])("with %p", (changes) => {
    expect(parseEvent(stored(changes))).toBeUndefined()
  })

  test.each(["{", "[]", '"text"'])("that is no event: %p", (line) => {
    expect(parseEvent(line)).toBeUndefined()
  })
})

/** The event a diagnostics bundle holds for a stored one. */
const bundled = (changes: object) => {
  const r = diagnosticsEvent(stored(changes))
  if (Result.isFailure(r)) throw new Error(r.failure.message)
  return r.success
}

describe("a diagnostics bundle", () => {
  const PERSON = "planted-person"
  const ADDRESS = "planted@example.com"
  const HOME = `/Users/${PERSON}/.local/share/local-base`
  test.each<[string, object]>([
    ["the root", { attributes: { root: HOME } }],
    ["a key's name, in capitals", { attributes: { AUTH_PRINCIPAL_NAME: PERSON } }],
    ["a key's name", { attributes: { auth_principal_name: PERSON } }],
    ["a key's id", { attributes: { auth_principal_id: PERSON } }],
    ["who acted", { attributes: { actor_id: PERSON } }],
    ["what they acted on", { attributes: { target_id: PERSON } }],
    ["an address", { attributes: { email: ADDRESS } }],
    ["a path in the message", { message: `Could not open ${HOME}/gateway.db: no such file.` }],
    ["a path in the error", { error: { message: `open ${HOME}: denied` } }],
    ["a path in an attribute", { attributes: { detail: `stat ${HOME}` } }],
    ["a Linux home", { message: `open /home/${PERSON}/x: denied` }],
    ["an address in the message", { message: `The mail server refused ${ADDRESS}.` }],
    ["an address in the error", { error: { message: `550 no such user ${ADDRESS}` } }],
    ["an address in an attribute", { attributes: { detail: `to ${ADDRESS}` } }]
  ])("doesn't say who it came from: %s", (_, changes) => {
    expect(JSON.stringify(bundled(changes))).not.toMatch(/planted/)
  })

  test.each<[object, object]>([
    [
      { message: "Authorization: Bearer abcdefghijklmnop token=hf_abcdefghijklmnop" },
      { message: "Authorization=[REDACTED] [REDACTED] token=[REDACTED]" }
    ],
    [{ message: 'payload {"prompt": "hello"}' }, { message: "[REDACTED REQUEST OR MODEL CONTENT]" }],
    [
      { message: "see https://user:pass@example.com/x?api_key=secret&ok=1" },
      { message: "see https://[REDACTED]@example.com/x?api_key=[REDACTED]" }
    ],
    [{ message: "cookie: session=abc; other=1" }, { message: "cookie: [REDACTED]" }],
    [{ component: "auth-token-abcdefghijklmnop" }, { component: "diagnostics" }],
    [
      { error: { type: "Error", message: "spawn failed: password=hunter2" } },
      { error: { message: "spawn failed: password=[REDACTED]" } }
    ],
    [
      { attributes: { api_key: "lb_abcdefghijklmnop", completion_tokens: -1, note: "Bearer abcdefghijkl" } },
      { attributes: { api_key: REDACTED, completion_tokens: REDACTED, note: "Bearer [REDACTED]" } }
    ]
  ])("redacts again what the log let through: %p", (changes, want) => {
    expect(bundled(changes)).toEqual({ ...EVENT, ...want })
  })

  test("leaves out the request, its trace and its HTTP details, and keeps what helps", () => {
    const useful = {
      severity: "error",
      eventName: "runtime.exited",
      attributes: { model_id: "qwen", status: 503, auth_source: "stored_key", ok: true, detail: "/opt/local-base/x" }
    }
    const message = "\u001b[31mCould not open\u001b[0m /Users/someone/.local/share/local-base/gateway.db: no such file."
    expect(bundled({ ...useful, message, requestId: "req-1", trace: TRACE, http: HTTP })).toEqual({
      ...EVENT,
      ...useful,
      message: expect.stringMatching(/^Could not open .*gateway\.db: no such file\.$/)
    })
  })
})

test("a size or token count is kept only as a number, and anything else under such a name is redacted", () => {
  for (const key of ["input_chars", "output_bytes", "prompt_tokens"]) {
    expect([256, "the secret text", -1].map((v) => attribute(key, v)?.[1])).toEqual([256, REDACTED, REDACTED])
  }
  for (const key of ["input", "input_text", "output", "output_text", "prompt"]) {
    expect([key, attribute(key, 256)?.[1]]).toEqual([key, REDACTED])
  }
})

test("an event is written with sorted keys, escaped HTML and redacted secrets", () => {
  const { event } = buildEvent({
    time: new Date("2026-10-20T10:00:00.5Z"),
    level: LevelError,
    message: "Backend <exited> & gone",
    attrs: [
      ["event", "Runtime.Exited"],
      ["component", "llama.server"],
      ["request_id", "req-1"],
      ["error", new Error("exit status 1")],
      ["error_type", "ExitError"],
      ["model_id", "qwen"],
      ["api_key", "lb_abcdefghijklmnop"],
      ["nested", new Group([["inner", true]])],
      ["http", { method: "GET", path: "/app/settings", status: 200, durationMs: 1.5 }]
    ]
  })
  const line = marshalSorted({ ...event, id: EVENT.id })
  expect(line).toBe(
    `{"attributes":{"api_key":"[REDACTED]","inner":true,"model_id":"qwen","ui_route":"/app/settings"},` +
      `"category":"runtime","component":"llama-server","error":{"message":"exit status 1","type":"ExitError"},` +
      `"eventName":"runtime.exited","http":{"durationMs":1.5,"method":"GET","path":"/app","status":200},` +
      `"id":"${EVENT.id}","message":"Backend \\u003cexited\\u003e \\u0026 gone",` +
      `"requestId":"req-1","runtime":"gateway","schemaVersion":2,"severity":"error","timestamp":"2026-10-20T10:00:00.500Z"}`
  )
  expect(parseEvent(line)).toBeDefined()
})

test("an event given nothing usable falls back to defaults", () => {
  const { event } = buildEvent({
    time: new Date(0),
    level: LevelInfo - 4,
    message: "",
    attrs: [
      ["category", "nope"],
      ["runtime", "kokoro"],
      ["request_id", "has a space"]
    ]
  })
  expect(event).toMatchObject({
    message: "Unknown error",
    severity: "debug",
    category: "gateway",
    runtime: "gateway",
    eventName: "localbase.event"
  })
  expect(event["requestId"]).toBeUndefined()
})

test.each([
  ["/_localbase/backends", "/_localbase/model-management", "/_localbase/backends"],
  ["/app/assets/0123456789ab/js/x.js", "/app/assets/{asset}", ""],
  ["/nope", "unmatched-route", ""]
])("the route logged for %s is %s", (path, route, uiPage) => {
  expect(canonicalRoute(path)).toEqual({ route, uiPage })
})

test("long text ends in an ellipsis", () => {
  expect(boundedText("x".repeat(10), 5)).toBe("xxxx…")
})

test("an event prints for a person, and is filtered by its time in any zone", () => {
  const http = { method: "GET", path: "/v1/models", status: 200, durationMs: 12.25 }
  const e = parseEvent(stored({ timestamp: "2024-02-29T23:00:00-05:00", message: "ok", http }))
  if (e === undefined) throw new Error("not an event")
  expect(human(e)).toBe("2024-02-29T23:00:00-05:00 INFO gateway ok GET /v1/models 200 12.2ms")
  expect(matches({ since: new Date("2024-03-01T03:00:00Z") }, e)).toBe(true)
  expect(matches({ since: new Date("2024-03-01T05:00:00Z") }, e)).toBe(false)
})

test.each([
  [0.25, "0.2"],
  [0.75, "0.8"],
  [1.15, "1.1"],
  [-0.25, "-0.2"],
  [1e21, "1000000000000000000000.0"]
])("fixed1(%p) is %s", (x, want) => {
  expect(fixed1(x)).toBe(want)
})
