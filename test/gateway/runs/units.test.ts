// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a run makes of a backend's or a caller's odd input, which HTTP alone can't reach case by case. */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { expectWorkInStep } from "../../growth.ts"
import { ApiError } from "../../../src/gateway/httpx/errors.ts"
import { MAX_FORM_PARTS } from "../../../src/gateway/httpx/multipart.ts"
import { streamingChatBody } from "../../../src/gateway/runs/chatbody.ts"
import { requestModel } from "../../../src/gateway/runs/model.ts"
import { addChunk, emptyOutput } from "../../../src/gateway/runs/output.ts"
import { decodeRecord, encodeRecord, type RunRecord } from "../../../src/gateway/runs/record.ts"
import { Run } from "../../../src/gateway/runs/run.ts"
import {
  afterTheStop,
  CHAT_TARGET,
  listError,
  memoryFullError,
  MAX_LIST_ERROR_TEXT,
  RUN_MAX_TOOL_CALLS,
  type RunError
} from "../../../src/gateway/runs/runs.ts"
import { CheckpointStore } from "../../../src/gateway/runs/store.ts"
import { boundedText, redactUrlCredentials } from "../../../src/obs/event.ts"
import { tempDir } from "../../fixture.ts"
import { cases } from "../gatewaytest.ts"

cases<[body: string, want: object | string]>(
  [
    [`{"a":1}`, { a: 1, stream: true, stream_options: { include_usage: true } }],
    [
      `{"stream":false,"stream_options":{"x":1,"include_usage":false}}`,
      { stream: true, stream_options: { x: 1, include_usage: true } }
    ],
    [`{"stream_options":[1]}`, { stream: true, stream_options: { include_usage: true } }],
    [`{`, "Invalid JSON payload."],
    [`{"a":1} x`, "Invalid JSON payload."],
    [`[1]`, "Validation failed: : Invalid input: expected object, received array"],
    [`null`, "Validation failed: : Invalid input: expected object, received null"]
  ],
  (text, want) => {
    const body = streamingChatBody(text)
    expect(body instanceof ApiError ? body.message : JSON.parse(body)).toEqual(want)
  }
)

const toolDelta = (index: number | undefined, id: string, args = "{}") => ({
  choices: [{ index: 0, delta: { tool_calls: [{ index, id, function: { name: "", arguments: args } }] } }]
})

test("a backend's tool call index can't decide how much is allocated", () => {
  const out = emptyOutput()
  for (const index of [1_000_000, RUN_MAX_TOOL_CALLS, -1, 1.5]) addChunk(out, toolDelta(index, "x"))
  expect(out.toolCalls).toEqual([])
  addChunk(out, toolDelta(undefined, "first"))
  addChunk(out, toolDelta(RUN_MAX_TOOL_CALLS - 1, "last"))
  expect([out.toolCalls.length, out.toolCalls[0]?.["id"], out.toolCalls.at(-1)?.["id"]]).toEqual([
    RUN_MAX_TOOL_CALLS,
    "first",
    "last"
  ])
})

test("a run's view shares nothing that later chunks change", () => {
  const run = new Run({ target: CHAT_TARGET })
  addChunk(run.output, toolDelta(0, "a", `{"x"`))
  const { output } = run.view(true)
  addChunk(run.output, toolDelta(0, "b", `:1}`))
  expect(output).toMatchObject({ toolCalls: [{ id: "a", function: { arguments: `{"x"` } }] })
})

test("only a chat's first choice is kept", () => {
  const out = emptyOutput()
  addChunk(out, { choices: [{ index: 0, delta: { content: "a", reasoning: "r" } }] })
  addChunk(out, { choices: [{ index: 1, delta: { content: "other" } }] })
  addChunk(out, { choices: [{ delta: { content: "b" }, finish_reason: "stop" }], usage: { total_tokens: 3 } })
  expect(out).toMatchObject({ content: "ab", reasoning: "r", finishReason: "stop", usage: { total_tokens: 3 } })
})

const FORM = "multipart/form-data; boundary=b"
const part = (name: string, value = "") => `--b\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
cases<[type: string, model: string, body: string]>(
  [
    [FORM, "whisper", part(`file"; filename="a.wav`, "RIFF") + part("model", "whisper") + "--b--\r\n"],
    [FORM, "last", part("x").repeat(MAX_FORM_PARTS - 1) + part("model", "last") + "--b--\r\n"],
    [FORM, "", part("x").repeat(MAX_FORM_PARTS) + part("model", "too-late") + "--b--\r\n"],
    [FORM, "", "junk"],
    ["application/json", "m1", `{"model":"m1","input":"x"}`],
    ["application/json", "", `{"model":5}`]
  ],
  (type, model, body) => expect(requestModel(type, new TextEncoder().encode(body))).toBe(model)
)

test("a checkpoint reads back as it was written", () => {
  const record: RunRecord = {
    id: "run_0123456789abcdef0123456789abcdef",
    object: "localbase.run",
    owner: "local",
    target: CHAT_TARGET,
    label: "Chat",
    model: "m",
    status: "failed",
    reason: "memory_limit",
    error: { type: "server_error", code: "x" },
    requestId: "",
    createdAt: Date.UTC(2026, 11, 14, 10, 0, 0, 120),
    startedAt: Date.UTC(2026, 11, 14, 10, 0, 1),
    endedAt: undefined,
    expiresAt: Date.UTC(2026, 11, 14, 10, 30, 0, 5),
    events: 3
  }
  const output = {
    ...emptyOutput(),
    content: "a & b",
    toolCalls: [{ type: "function", id: "c1", function: { name: "f", arguments: "{}" } }],
    usage: { total_tokens: 3, prompt_tokens: 1 }
  }
  expect(decodeRecord(encodeRecord(record, output))).toEqual({ record, output })
})

cases<[notARecord: string]>(
  [
    ["x"],
    ["[]"],
    [`{"id":5}`],
    [`{"id":"a","createdAt":"yesterday"}`],
    [`{"id":"a","error":"no"}`],
    [`{"id":"a","events":1.5}`],
    [`{"id":"a","output":{"content":5}}`]
  ],
  (text) => expect(decodeRecord(text)).toBeUndefined()
)

test("checkpoints are written in order, the newest last, and all of them before closing", async () => {
  const dir = tempDir()
  const [a, b] = [join(dir, "a.json"), join(dir, "b.json")]
  const store = new CheckpointStore()
  const flushed = () => Effect.runPromise(store.flush)
  for (let i = 0; i < 50; i++) store.write(a, String(i))
  store.write(b, "1")
  store.remove(b)
  store.write(join(dir, "missing", "c.json"), "x")
  await flushed()
  expect([fs.readFileSync(a, "utf8"), fs.readdirSync(dir)]).toEqual(["49", ["a.json"]])
  store.remove(b)
  store.write(b, "2")
  for (let i = 0; i < 20; i++) store.write(a, String(i))
  await Effect.runPromise(store.close)
  expect([a, b].map((path) => fs.readFileSync(path, "utf8"))).toEqual(["19", "2"])
})

const NO_RESULT = { type: "server_error", code: "upstream_error", message: "The run ended without a result." }
const WHOLE = {
  type: "t",
  message: "m",
  param: "p",
  oldestExpiresAt: "2026-11-12T00:00:00Z",
  heldBytes: 1 << 20,
  limitBytes: 2 << 20,
  finishedBytes: 3,
  code: 400
}
cases<[what: string, error: Record<string, unknown>, kept: RunError]>(
  [
    ["a whole error is kept", WHOLE, WHOLE],
    ["a code alone is enough", { code: "x" }, { code: "x" }],
    ["an empty error says why", {}, NO_RESULT],
    ["unknown fields are dropped", { detail: "x", error: { message: "nested" } }, NO_RESULT],
    [
      "a text that isn't one is dropped",
      { type: 5, message: 5, param: true, oldestExpiresAt: 1, code: 1.5 },
      NO_RESULT
    ],
    [
      "a number that isn't one is dropped",
      { heldBytes: 1.5, limitBytes: "7", finishedBytes: true, code: {} },
      NO_RESULT
    ]
  ],
  (_what, error, kept) => expect(listError(error)).toEqual(kept)
)

const MINUTE = 60_000
test("full memory names what finished runs hold and when the oldest of them goes", () => {
  const MIB = 1 << 20
  const soon = Date.UTC(2026, 10, 3, 9, 15)
  const finished = [30, 0, 30].map((later) => ({ terminal: true, held: MIB, expiresAt: soon + later * MINUTE }))
  const running = { terminal: false, held: 5 * MIB, expiresAt: undefined }
  const full = (runs: Array<typeof running | (typeof finished)[number]>) =>
    memoryFullError(runs, 8 * MIB, 7 * MIB, soon - 29 * MINUTE)
  expect(full([running, ...finished])).toMatchObject({
    message: expect.stringMatching(
      /holding 8 MiB of memory, and the limit is 7 MiB.*hold 3 MiB.*oldest expires 29 minutes after this was stopped \(09:15 UTC\)/
    ),
    finishedBytes: 3 * MIB,
    oldestExpiresAt: "2026-11-03T09:15:00Z"
  })
  expect(full([running]).message).toContain("wait for the running ones")
})
cases<[wait: string, ms: number]>(
  [
    ["less than a minute", -MINUTE],
    ["less than a minute", MINUTE / 2],
    ["1 minute", MINUTE],
    ["2 minutes", MINUTE + 1000],
    ["1 hour", 59.5 * MINUTE],
    ["1 hour 1 minute", 61 * MINUTE],
    ["2 hours", 120 * MINUTE],
    ["2 hours 5 minutes", 125 * MINUTE]
  ],
  (wait, ms) => expect(afterTheStop(ms)).toBe(wait)
)

test("a long backend error is bounded and its URL credentials are redacted in linear time", async () => {
  expect(redactUrlCredentials("see https://user:pw@host/x and ftp://a@b, not c@d")).toBe(
    "see https://[REDACTED]@host/x and ftp://[REDACTED]@b, not c@d"
  )
  for (const end of ["", "://"])
    await expectWorkInStep(
      400 << 10,
      (length) => "x".repeat(length) + end,
      (text) => boundedText(text, MAX_LIST_ERROR_TEXT)
    )
})
