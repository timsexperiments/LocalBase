// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * crash_test.go: a backend that crashes under a request is a transient failure, and the next request
 * starts it again, so the client gets what every transient failure gets: 503 with Retry-After
 * (DESIGN §13.6).
 */
import { describe, expect, test } from "bun:test"
import {
  CHAT_MODEL,
  chatBody,
  DECISION_MODEL,
  EMBEDDING_MODEL,
  type Gateway,
  newGateway,
  waitFor
} from "../gatewaytest.ts"
import { IMAGE_MODEL, mediaGateway, pcm16WAV, SPEECH_MODEL, TRANSCRIPTION_MODEL } from "./media.ts"

interface Answer {
  readonly status: number
  readonly retry: string
  readonly code: string
  readonly body: string
}

const answer = async (res: Response): Promise<Answer> => {
  const body = await res.text()
  let code = ""
  try {
    code = String((JSON.parse(body) as { error?: { code?: unknown } }).error?.code ?? "")
  } catch {
    // not JSON
  }
  return { status: res.status, retry: res.headers.get("retry-after") ?? "", code, body }
}

const post = async (g: Gateway, path: string, body: string) =>
  answer(await g.fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body }))

const expectCrashAnswer = (what: string, r: Answer) => {
  expect([what, r.status, r.code, r.retry !== ""]).toEqual([what, 503, "service_unavailable", true])
}

describe("an LLM crash answers 503", () => {
  test.each([
    ["chat before answering", "/v1/chat/completions", chatBody("fake:die")],
    ["chat partway through its answer", "/v1/chat/completions", chatBody("fake:die-body")],
    ["embeddings", "/v1/embeddings", `{"model":"${EMBEDDING_MODEL}","input":"fake:die"}`],
    [
      "decision",
      "/v1/systemone",
      `{"model":"${DECISION_MODEL}","state":"fake:die","questions":{"q":{"type":"choice","criteria":{"a":"x","b":"y"}}}}`
    ]
  ])("%s", async (name, path, body) => {
    const g = await newGateway({ fake: true, noAuth: true })
    expectCrashAnswer(name, await post(g, path, body))
    expect(await waitFor(5000, () => g.llm.running().modelId === "")).toBe(true)
    const next = await post(g, "/v1/chat/completions", chatBody("hi"))
    expect([next.status, next.body]).toEqual([200, next.body])
    expect(CHAT_MODEL).not.toBe("")
  })
})

const comesBack = (send: () => Promise<Answer>) => waitFor(5000, async () => (await send()).status === 200)

test("an image crash answers 503", async () => {
  const { g } = await mediaGateway("image", IMAGE_MODEL)
  for (const prompt of ["fake:die", "fake:die-body"]) {
    expectCrashAnswer(prompt, await post(g, "/v1/images/generations", JSON.stringify({ prompt })))
    expect([prompt, await comesBack(() => post(g, "/v1/images/generations", `{"prompt":"a boat"}`))]).toEqual([
      prompt,
      true
    ])
  }
})

test("a speech crash answers 503", async () => {
  const { g } = await mediaGateway("tts", SPEECH_MODEL)
  const speech = (input: string) => JSON.stringify({ model: SPEECH_MODEL, input, voice: "default" })
  for (const input of ["fake:die", "fake:die-body"]) {
    expectCrashAnswer(input, await post(g, "/v1/audio/speech", speech(input)))
    expect([input, await comesBack(() => post(g, "/v1/audio/speech", speech("good morning")))]).toEqual([input, true])
  }
})

/** testWAV: a short mono 16 kHz silence. */
const testWAV = () => pcm16WAV(16000, new Uint8Array(16000))

test("a transcription crash answers 503", async () => {
  const { g } = await mediaGateway("stt", TRANSCRIPTION_MODEL)
  const send = async (prompt: string) => {
    const form = new FormData()
    form.append("model", TRANSCRIPTION_MODEL)
    form.append("prompt", prompt)
    form.append("file", new Blob([testWAV()], { type: "audio/wav" }), "a.wav")
    return answer(await g.fetch("/v1/audio/transcriptions", { method: "POST", body: form }))
  }
  for (const prompt of ["fake:die", "fake:die-body"]) {
    expectCrashAnswer(prompt, await send(prompt))
    expect([prompt, await comesBack(() => send("the harbor"))]).toEqual([prompt, true])
  }
})
