// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Speech cut at the frame cap is passed on unchanged and says so, on every way /v1 is reached. */
import { expect, test } from "bun:test"
import { waitFor } from "../gatewaytest.ts"
import { RunClient } from "../runs/harness.ts"
import { mediaGateway, SPEECH_MODEL } from "./media.ts"

const SPEECH = "/v1/audio/speech"
const CAP_BYTES = 44 + 256 * 1920 * 2
const CUT = Array.from({ length: 100 }, (_, i) => `${i + 1}, `)
  .join("")
  .slice(0, 256)
const FITS =
  "The old lighthouse stood at the edge of the bay, and every evening the keeper climbed its narrow stairs. ".repeat(2)
const HEADER = "x-localbase-audio-truncated"
const speech = (input: string, extra = {}) => ({ model: SPEECH_MODEL, input, voice: "default", ...extra })

test("an answer says it in a header, and the log without the text", async () => {
  const { g } = await mediaGateway("tts", SPEECH_MODEL)
  const lines = () => g.logs.events("speech.output_truncated")
  const cut = await g.fetch(SPEECH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(speech(CUT))
  })
  expect([cut.headers.get(HEADER), (await cut.arrayBuffer()).byteLength]).toEqual(["true", CAP_BYTES])
  expect(lines()[0]?.level).toBe("Warn")
  expect({ ...lines()[0]?.ann, ...lines()[0]?.attrs }).toMatchObject({
    request_id: cut.headers.get("x-localbase-request-id"),
    model_id: SPEECH_MODEL,
    frames: 256,
    input_chars: 256
  })
  expect(g.logged()).not.toContain("1, 2, 3")
  for (const extra of [{ response_format: "pcm" }, { stream_format: "audio" }, { stream_format: "sse" }])
    expect([extra, (await g.post(SPEECH, speech(CUT, extra))).headers.get(HEADER)]).toEqual([extra, "true"])
  const before = lines().length
  expect((await g.post(SPEECH, speech(FITS))).headers.get(HEADER)).toBeNull()
  expect(lines().length).toBe(before)
})

test("a run says it in its result's notes and on its end event", async () => {
  const { g } = await mediaGateway("tts", SPEECH_MODEL)
  const client = new RunClient(g.url)
  const notesOf = async (input: string) => {
    const { json } = await g.post("/_localbase/runs" + SPEECH, speech(input))
    const done = await client.waitStatus(json.id, "completed")
    const last = (await client.events(json.id)).events.at(-1)
    return [json.id, (done["result"] as { notes?: unknown }).notes, last?.name, JSON.parse(last!.data).result.notes]
  }
  const [id, ...notes] = await notesOf(CUT)
  expect(notes).toEqual([["audio_truncated"], "end", ["audio_truncated"]])
  const result = await g.fetch(`/_localbase/runs/${id}/result`)
  expect((await result.arrayBuffer()).byteLength).toBe(CAP_BYTES)
  const completed = () => g.logs.events("run.completed")[0]
  expect(await waitFor(2000, () => completed() !== undefined)).toBe(true)
  expect({ ...completed()?.ann, ...completed()?.attrs }["output_bytes"]).toBe(CAP_BYTES)
  expect((await notesOf(FITS)).slice(1)).toEqual([undefined, "end", undefined])
})
