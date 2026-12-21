// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * speech_truncation_test.go: audio cut at the frame cap is unchanged and says so, on every way /v1
 * answers and on a run's result, and the production log pipeline records it without the text.
 */
import { afterAll, expect, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Handler, LevelInfo } from "../../../src/obs/handler.ts"
import { Sink } from "../../../src/obs/sink.ts"
import { eventLogger } from "../../../src/obs/Telemetry.ts"
import { type Gateway, waitFor } from "../gatewaytest.ts"
import { mediaGateway, SPEECH_MODEL } from "./media.ts"

const dirs: Array<string> = []
afterAll(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** newSpeechGateway: the fake tts-server behind a no-auth gateway, logging through the production pipeline. */
const newSpeechGateway = async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "lb-speech-logs-"))
  dirs.push(dir)
  const handler = new Handler(Sink.openSync(dir), LevelInfo)
  const { g } = await mediaGateway("tts", SPEECH_MODEL, { logger: eventLogger(handler, { correlate: false }) })
  const logs = () => {
    const path = join(dir, "events.jsonl")
    return fs.existsSync(path) ? fs.readFileSync(path, "utf8") : ""
  }
  return { g, logs }
}

/** numberList: "1, 2, 3, ..." to 256 characters, the input that exposed the cut on the real runtime. */
const numberList = (): string => {
  let s = ""
  for (let i = 1; s.length < 256; i++) s += `${i}, `
  return s.slice(0, 256)
}

const SPEECH_PROSE =
  "The old lighthouse stood at the edge of the bay, and every evening the keeper climbed its narrow stairs to light the lamp. " +
  "Ships passing in the dark would see the beam sweep across the water and know that the rocks were near and home was not far away now."

const speechBody = (input: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ model: SPEECH_MODEL, input, voice: "default", ...extra })

const SPEECH_CAP_BYTES = 256 * 1920 * 2

type Json = Record<string, unknown>

/** loggedEvent: the first event of a name in the pipeline's JSONL. */
const loggedEvent = (jsonl: string, name: string): Json => {
  for (const line of jsonl.split("\n")) {
    try {
      const e = JSON.parse(line) as Json
      if (e["eventName"] === name) return e
    } catch {
      // not an event
    }
  }
  throw new Error(`no ${name} event in:\n${jsonl}`)
}

const post = async (g: Gateway, path: string, body: string) => {
  const res = await g.fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body })
  return { status: res.status, headers: res.headers, body: new Uint8Array(await res.arrayBuffer()) }
}

// Audio cut at the frame cap is unchanged, and says so: a warn event without the text, and a header
// on every way /v1 can answer.
test("speech truncation is visible", async () => {
  const { g, logs } = await newSpeechGateway()
  const numbers = numberList()
  expect(numbers.length).toBe(256)
  const r = await post(g, "/v1/audio/speech", speechBody(numbers))
  expect([r.status, r.headers.get("x-localbase-audio-truncated")]).toEqual([200, "true"])
  const first = r.headers.get("x-localbase-request-id")
  expect(r.body.length).toBe(44 + SPEECH_CAP_BYTES)
  expect(Buffer.from(r.body.subarray(0, 4)).toString("latin1")).toBe("RIFF")
  for (const extra of [{ response_format: "pcm" }, { stream_format: "audio" }, { stream_format: "sse" }]) {
    const got = await post(g, "/v1/audio/speech", speechBody(numbers, extra))
    expect([extra, got.headers.get("x-localbase-audio-truncated")]).toEqual([extra, "true"])
  }
  expect(await waitFor(2000, () => logs().includes("speech.output_truncated"))).toBe(true)
  const event = loggedEvent(logs(), "speech.output_truncated")
  const attrs = (event["attributes"] ?? {}) as Json
  expect([event["severity"], event["requestId"], attrs["model_id"], attrs["frames"], attrs["input_chars"]]).toEqual([
    "warn",
    first,
    SPEECH_MODEL,
    256,
    256
  ])
  expect(logs()).not.toContain("1, 2, 3")

  // Audio that fits is not flagged.
  const count = () => logs().split("speech.output_truncated").length - 1
  const before = count()
  const prose = await post(g, "/v1/audio/speech", speechBody(SPEECH_PROSE))
  expect([prose.status, prose.headers.get("x-localbase-audio-truncated")]).toEqual([200, null])
  expect(prose.body.length).toBeLessThan(44 + SPEECH_CAP_BYTES)
  expect(count()).toBe(before)
})

// Run results keep no headers, so the same flag is result.notes, on the run object and on its end
// event; the audio is the same bytes.
test("speech truncation in a run", async () => {
  const { g, logs } = await newSpeechGateway()
  const doJSON = async (method: string, path: string, body?: string): Promise<readonly [number, Json]> => {
    const res = await g.fetch(path, {
      method,
      ...(body === undefined ? {} : { body, headers: { "Content-Type": "application/json" } })
    })
    const text = await res.text()
    try {
      return [res.status, JSON.parse(text) as Json]
    } catch {
      return [res.status, {}]
    }
  }
  const start = async (input: string) => {
    const [code, m] = await doJSON("POST", "/_localbase/runs/v1/audio/speech", speechBody(input))
    expect([code, m]).toEqual([202, m])
    return String(m["id"])
  }
  const completed = async (id: string) => {
    let m: Json = {}
    const ok = await waitFor(20_000, async () => {
      m = (await doJSON("GET", "/_localbase/runs/" + id))[1]
      return m["status"] === "completed"
    })
    expect([ok, m["status"]]).toEqual([true, "completed"])
    return m
  }
  const notes = (run: Json) => ((run["result"] ?? {}) as Json)["notes"]
  let id = await start(numberList())
  const m = await completed(id)
  expect(notes(m)).toEqual(["audio_truncated"])

  // The end event, the stream's last.
  const events = await (await g.fetch(`/_localbase/runs/${id}/events`)).text()
  const blocks = events.split("\n\n").filter((b) => b.includes("event:") || b.includes("data:"))
  const last = blocks.at(-1) ?? ""
  const name = /^event: *(.*)$/m.exec(last)?.[1]
  const data = /^data: *(.*)$/m.exec(last)?.[1] ?? "{}"
  expect([name, notes(JSON.parse(data) as Json)]).toEqual(["end", ["audio_truncated"]])

  const result = new Uint8Array(await (await g.fetch(`/_localbase/runs/${id}/result`)).arrayBuffer())
  expect(result.length).toBe(44 + SPEECH_CAP_BYTES)
  // The run's size survives the log pipeline too.
  expect(await waitFor(2000, () => logs().includes(`"run.completed"`))).toBe(true)
  expect(((loggedEvent(logs(), "run.completed")["attributes"] ?? {}) as Json)["output_bytes"]).toBe(result.length)

  id = await start(SPEECH_PROSE)
  const prose = await completed(id)
  expect(prose["result"]).toBeDefined()
  expect(notes(prose)).toBeUndefined()
})
