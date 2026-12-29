// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { MemoryStorage, script, useGlobals } from "./support.ts"

const { sseParser, response, endMessage } = await script("runs")
const { streamText } = await script("chat-stream")
const globals = useGlobals()

const stream =
  'id: 1\nevent: status\ndata: {"status":"in_progress"}\n\n: ping\n\nid: 2\nevent: chunk\ndata: {"a":1}\n\nid: 3\nevent: end\ndata: {"status":"completed"}\n\n'

describe("sseParser", () => {
  test("whole stream: ids, events, data; comments skipped", () => {
    expect(sseParser()(stream)).toEqual([
      { id: "1", event: "status", data: '{"status":"in_progress"}' },
      { id: "2", event: "chunk", data: '{"a":1}' },
      { id: "3", event: "end", data: '{"status":"completed"}' }
    ])
  })
  test("any chunking gives the same messages", () => {
    const whole = sseParser()(stream)
    for (let size = 1; size < 12; size++) {
      const parse = sseParser()
      const out = []
      for (let i = 0; i < stream.length; i += size) out.push(...parse(stream.slice(i, i + size)))
      expect(out).toEqual(whole)
    }
  })
  test("CRLF line endings and multi-line data", () => {
    expect(sseParser()("data: a\r\ndata: b\r\n\r\n")).toEqual([{ id: "", event: "message", data: "a\nb" }])
  })
  test("an incomplete message waits for its blank line", () => {
    const parse = sseParser()
    expect(parse("id: 4\ndata: x\n")).toEqual([])
    expect(parse("\n")).toEqual([{ id: "4", event: "message", data: "x" }])
  })
})

const event = (id: number, name: string, data: object) => `id: ${id}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`
const chunk = (id: number, content: string) => event(id, "chunk", { choices: [{ index: 0, delta: { content } }] })
const end = (id: number, status: string, reason?: string) => event(id, "end", { status, reason })
const snapshot = (id: number, content: string) => event(id, "snapshot", { status: "interrupted", output: { content } })
const restarted = (id: number) => end(id, "interrupted", "gateway_restart")
const unloading = event(1, "error", { error: { code: "model_unloading", message: "Model is unloading." } })

/** Reads a run whose event stream drops after each of these. */
const readRun = async (streams: ReadonlyArray<string>, run: object = {}) => {
  const left = [...streams]
  const resumedAfter: Array<string | null> = []
  globals({
    document: { hidden: false, addEventListener() {}, dispatchEvent() {} },
    localStorage: new MemoryStorage(),
    fetch: async (url: string, init: RequestInit = {}) => {
      if (!url.endsWith("/events")) return Response.json(run)
      resumedAfter.push(new Headers(init.headers).get("last-event-id"))
      return new Response(left.shift() ?? "", { headers: { "content-type": "text/event-stream" } })
    }
  })
  let text = ""
  let why: string | undefined
  let ended: { status?: string; reason?: string } | undefined
  const onEnd = (r: typeof ended) => (ended = r)
  const error = await response({ id: "run_1", after: "", onEnd })
    .then((r: Response) =>
      streamText(
        r,
        (part: string) => (text += part),
        undefined,
        (reason: string) => (why = reason)
      )
    )
    .then(
      () => undefined,
      (e: Error) => e.message
    )
  return { why, text, ended, error, resumedAfter }
}

describe("a run's reply", () => {
  const RESTARTED = expect.stringContaining("LocalBase restarted")

  test.each<[string, ReadonlyArray<string>, string, unknown]>([
    ["streams to its end", [chunk(1, "Hello ") + chunk(2, "there") + end(3, "completed")], "Hello there", undefined],
    ["resumes after a drop", [chunk(1, "a"), chunk(2, "b") + end(3, "completed")], "ab", undefined],
    ["keeps its text when interrupted", [chunk(1, "partial") + restarted(2)], "partial", RESTARTED],
    [
      "adds only what it lacks from a snapshot",
      [chunk(1, "Hel"), snapshot(2, "Hello") + restarted(3)],
      "Hello",
      RESTARTED
    ],
    [
      "adds nothing when ahead of a snapshot",
      [chunk(1, "Hello, more"), snapshot(2, "Hello") + restarted(3)],
      "Hello, more",
      RESTARTED
    ],
    ["starts from a snapshot", [snapshot(1, "All of it") + restarted(2)], "All of it", RESTARTED],
    [
      "says its model was unloading",
      [unloading + end(2, "failed")],
      "",
      expect.stringContaining("memory was being freed")
    ]
  ])("%s", async (_, streams, text, error) => {
    expect(await readRun(streams)).toMatchObject({ text, error })
  })

  test("says why the model stopped when only the snapshot does", async () => {
    const last = event(2, "snapshot", { status: "completed", output: { content: "Hello", finishReason: "length" } })
    const { text, why, error } = await readRun([chunk(1, "Hello"), last + end(3, "completed")])
    expect([text, why, error]).toEqual(["Hello", "length", undefined])
  })

  test("resumes from the last event it saw", async () => {
    const { resumedAfter } = await readRun([chunk(1, "a"), chunk(2, "b") + end(3, "completed")])
    expect(resumedAfter.map((id) => id ?? "")).toEqual(["", "1"])
  })

  test("ends with the run's own state when nothing is left to stream", async () => {
    const run = { id: "run_1", status: "interrupted", reason: "gateway_restart", output: { content: "x" } }
    const { ended, error } = await readRun([chunk(5, "x")], run)
    expect([ended, error]).toEqual([
      { id: "run_1", status: "interrupted", reason: "gateway_restart" } as object,
      RESTARTED
    ])
  })
})

test.each(["model_too_large", "insufficient_memory", "backend_startup_failed"])(
  "a run refused with %s keeps the gateway's sentence",
  (code) => {
    const message = "Not enough free memory to start this model: it needs 30.9 GiB."
    expect(endMessage({ status: "failed", error: { code, message } })).toBe(message)
  }
)
