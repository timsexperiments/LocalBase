// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Transcription: silence, context and what whisper-server is asked. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { cleanupStack } from "../../fixture.ts"
import type { Gateway } from "../gatewaytest.ts"
import { mediaGateway, pcm16WAV, TRANSCRIPTION_MODEL } from "./media.ts"

const cleanup = cleanupStack()
afterAll(cleanup.run)

const NAMES = "Siobhan, Qwen, LocalBase, Vulkan."
const SAID = "The harbor was quiet this morning. A few gulls circled above the boats. Nobody seemed in a hurry."

/** A gateway over whisper-server, or one over a build that lacks the options in `without`. */
const open = async (without?: string) => {
  const log = join(cleanup.dir("lb-transcription-"), "asked.jsonl")
  process.env["GGML_FAKE_TRANSCRIPTION_LOG"] = log
  if (without !== undefined) process.env["GGML_FAKE_USAGE"] = without
  const { g } = await mediaGateway("stt", TRANSCRIPTION_MODEL)
  /** Loads the model, so the environment above is the one it starts with. */
  await transcribe(g, "warm-up.wav")
  delete process.env["GGML_FAKE_TRANSCRIPTION_LOG"]
  delete process.env["GGML_FAKE_USAGE"]
  const asked = async (recording: string, fields?: Fields) => {
    fs.writeFileSync(log, "")
    const answer = await transcribe(g, recording, fields)
    const requests = fs.readFileSync(log, "utf8").trim().split("\n")
    return { answer, requests: requests.map((line) => JSON.parse(line) as Record<string, string>) }
  }
  return { g, asked }
}

type Fields = Readonly<Record<string, string>>
const transcribe = (g: Gateway, recording: string, fields: Fields = {}) => {
  const form = new FormData()
  form.append("model", TRANSCRIPTION_MODEL)
  for (const [name, value] of Object.entries(fields)) form.append(name, value)
  form.append("file", new Blob([pcm16WAV(16000, new Uint8Array(3200))], { type: "audio/wav" }), recording)
  return g.post("/v1/audio/transcriptions", form)
}

describe("with voice detection", () => {
  let o: Awaited<ReturnType<typeof open>>
  beforeAll(async () => {
    o = await open()
  })

  describe.each(["silence.wav", "marker.wav"])("%s, which has no words, is", (recording) => {
    test.each([
      ["text", ""],
      ["srt", ""],
      ["vtt", "WEBVTT\n\n"]
    ])("an empty %s", async (response_format, body) => {
      const r = await transcribe(o.g, recording, { response_format, prompt: NAMES })
      expect([r.status, r.body.trim()]).toEqual([200, body.trim()])
    })

    test("empty JSON", async () => {
      const r = await transcribe(o.g, recording, { prompt: NAMES })
      expect([r.status, JSON.parse(r.body)]).toEqual([200, { text: "" }])
    })

    test.each([
      ["auto", { language: "unknown", detected_language: "unknown" }],
      ["es", { language: "es" }]
    ])("empty verbose_json, in language %s", async (language, want) => {
      const r = await transcribe(o.g, recording, { response_format: "verbose_json", language })
      const { text, segments, language: named, detected_language } = JSON.parse(r.body)
      expect([r.status, text, segments]).toEqual([200, "", []])
      expect({ language: named, detected_language }).toEqual({ detected_language: undefined, ...want } as never)
    })
  })

  test("context goes to the model", async () => {
    const { answer, requests } = await o.asked("a.wav", { prompt: NAMES })
    expect(JSON.parse(answer.body)).toEqual({ text: SAID })
    expect(requests.map((r) => r["prompt"])).toEqual([NAMES])
  })

  test.each([
    ["echo.wav", "json", SAID],
    ["echo.wav", "text", SAID],
    ["echo.wav", "verbose_json", SAID],
    ["japanese.wav", "json", "港は静かでした。"]
  ])("context that spoils %s as %s is left out of a second try", async (recording, response_format, want) => {
    const { answer, requests } = await o.asked(recording, { prompt: NAMES, response_format })
    expect(response_format === "text" ? answer.body.trim() : JSON.parse(answer.body).text).toBe(want)
    expect(requests.map((r) => r["prompt"])).toEqual([NAMES, undefined])
  })

  test("context echoed as subtitles is left out of a second try", async () => {
    const { answer } = await o.asked("echo.wav", { prompt: NAMES, response_format: "srt" })
    expect(answer.body).toContain("harbor")
    expect(answer.body).not.toContain("Siobhan")
  })

  test("segments leave out word times, which are of the audio without its silence", async () => {
    const { answer, requests } = await o.asked("a.wav", { response_format: "verbose_json" })
    expect(JSON.parse(answer.body).segments[0]).not.toHaveProperty("words")
    expect(requests[0]).not.toHaveProperty("vad")
  })

  test("asked for word times, the whole recording is heard, without context", async () => {
    const fields = { response_format: "verbose_json", "timestamp_granularities[]": "word", prompt: NAMES }
    const { answer, requests } = await o.asked("a.wav", fields)
    expect(JSON.parse(answer.body).segments[0].words).toHaveLength(1)
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ vad: "false" })
    expect(requests[0]).not.toHaveProperty("prompt")
  })
})

test("without voice detection it still transcribes, silence is empty, and context is never sent", async () => {
  const { asked } = await open("--suppress-nst")
  for (const [recording, text] of [
    ["a.wav", SAID],
    ["silence.wav", ""]
  ] as const) {
    const { answer, requests } = await asked(recording, { prompt: NAMES })
    expect([answer.status, JSON.parse(answer.body)]).toEqual([200, { text }])
    expect(requests).toHaveLength(1)
    expect(requests[0]).not.toHaveProperty("prompt")
    expect(requests[0]).not.toHaveProperty("vad")
  }
})
