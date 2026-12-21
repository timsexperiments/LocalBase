// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * model_too_large_test.go and unload_race_test.go: a model no memory can hold is refused for good on
 * every modality, and an unload that gives up leaves the other one draining.
 */
import { describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { crc32, deflateSync } from "node:zlib"
import type { HostProvider } from "../../../src/memory/host.ts"
import { GIB } from "../../../src/memory/estimate.ts"
import type { RuntimeFailure } from "../../../src/runtime/errors.ts"
import { run } from "../../runtime/llmtest.ts"
import { chatBody, DECISION_MODEL, EMBEDDING_MODEL, type Gateway, newGateway, waitFor } from "../gatewaytest.ts"
import { IMAGE_MODEL, mediaGateway, SPEECH_MODEL, TRANSCRIPTION_MODEL } from "./media.ts"

/** tinyHost: plenty of free memory, but a GPU working set too small for any model. */
const tinyHost: HostProvider = {
  topology: () => ({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 1 << 20 }),
  snapshot: Effect.succeed({ available: 60 * GIB, pressure: "normal" }),
  footprint: () => Effect.succeed(undefined)
}

interface Answer {
  readonly status: number
  readonly retry: string | null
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
  return { status: res.status, retry: res.headers.get("retry-after"), code, body }
}

const post = async (g: Gateway, path: string, body: string | FormData) =>
  answer(
    await g.fetch(path, {
      method: "POST",
      ...(typeof body === "string" ? { headers: { "Content-Type": "application/json" } } : {}),
      body
    })
  )

const expectTooLarge = (name: string, r: Answer) => {
  expect([name, r.status, r.code, r.retry]).toEqual([name, 422, "model_too_large", null])
}

/** An 8x8 transparent RGBA PNG. */
const tinyPNG = (): Uint8Array => {
  const chunk = (kind: string, data: Uint8Array) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(kind, "latin1"), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body))
    return Buffer.concat([len, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(8, 0)
  ihdr.writeUInt32BE(8, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const rows = Buffer.alloc(8 * (1 + 8 * 4)) // each row: filter 0, then 8 pixels
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(rows)),
      chunk("IEND", new Uint8Array(0))
    ])
  )
}

// Every modality answers 422: LLM routes (chat, embeddings, decisions), image generation and edits,
// speech and transcription.
describe("a model too large, on every modality", () => {
  test("llm", async () => {
    const g = await newGateway({ fake: true, noAuth: true, host: tinyHost })
    for (const [path, body] of [
      ["/v1/chat/completions", chatBody("hi")],
      ["/v1/embeddings", `{"model":"${EMBEDDING_MODEL}","input":"hi"}`],
      ["/v1/systemone", `{"model":"${DECISION_MODEL}","state":"x","questions":{"q":{"type":"noul"}}}`]
    ] as const) {
      expectTooLarge(path, await post(g, path, body))
    }
    expect(g.llm.running().modelId).toBe("")
  })

  test("image", async () => {
    const { g, svc } = await mediaGateway("image", IMAGE_MODEL, { host: tinyHost })
    expectTooLarge("generation", await post(g, "/v1/images/generations", `{"prompt":"a lighthouse"}`))
    expect(svc.running()).toBe("")
  })

  test("image edit", async () => {
    const editModel = "dreamshaper-v8" // the smallest with image-to-image
    const { g, svc } = await mediaGateway("image", editModel, { host: tinyHost })
    const form = new FormData()
    form.append("model", editModel)
    form.append("prompt", "a lighthouse")
    form.append("image", new Blob([tinyPNG()], { type: "image/png" }), "a.png")
    expectTooLarge("edit", await post(g, "/v1/images/edits", form))
    expect(svc.running()).toBe("")
  })

  test("speech", async () => {
    const { g, svc } = await mediaGateway("tts", SPEECH_MODEL, { host: tinyHost })
    const r = await post(
      g,
      "/v1/audio/speech",
      JSON.stringify({ model: SPEECH_MODEL, input: "hello", voice: "default" })
    )
    expectTooLarge("speech", r)
    expect(svc.running()).toBe("")
  })

  test("transcription", async () => {
    const { g, svc } = await mediaGateway("stt", TRANSCRIPTION_MODEL, { host: tinyHost })
    const form = new FormData()
    form.append("model", TRANSCRIPTION_MODEL)
    form.append("file", new Blob([new TextEncoder().encode("RIFF")], { type: "audio/wav" }), "a.wav")
    expectTooLarge("transcription", await post(g, "/v1/audio/transcriptions", form))
    expect(svc.running()).toBe("")
  })
})

/** What acquiring a model does within ms: "ok" (and released), its failure's tag, or "waiting". */
const tryAcquire = async (acquire: Effect.Effect<{ release(): void }, RuntimeFailure>, ms: number): Promise<string> => {
  const r = await run(Effect.result(Effect.timeoutOption(acquire, `${ms} millis`)))
  if (Result.isFailure(r)) return r.failure._tag
  if (r.success._tag === "None") return "waiting"
  r.success.value.release()
  return "ok"
}

interface Unloadable {
  acquire(id: string): Effect.Effect<{ release(): void }, RuntimeFailure>
  unload(id: string, waitMs: number): Effect.Effect<number, RuntimeFailure>
}

/** Two unloads of one model: the one that gives up must not end the other's drain. */
const unloadRace = async (rt: Unloadable, id: string) => {
  const held = await run(rt.acquire(id))
  const patient = run(Effect.result(rt.unload(id, 20_000)))
  expect(await waitFor(5000, async () => (await tryAcquire(rt.acquire(id), 100)) === "UnloadingError")).toBe(true)
  const impatient = await run(Effect.result(rt.unload(id, 50)))
  expect(Result.isFailure(impatient) ? impatient.failure._tag : "unloaded").toBe("BusyError")
  // A new request while the other unload still drains is refused.
  expect(await tryAcquire(rt.acquire(id), 500)).toBe("UnloadingError")
  held.release()
  return patient
}

test("an unload giving up leaves the other draining", async () => {
  const g = await newGateway({ fake: true, noAuth: true })
  const id = g.llm.snapshot().modelId
  const patient = await unloadRace(g.llm, id)
  expect(Result.isSuccess(patient) && patient.success > 0).toBe(true)
  expect(g.llm.running().modelId).toBe("")
}, 30_000)

test("a service unload giving up leaves the other draining", async () => {
  const { svc } = await mediaGateway("stt", TRANSCRIPTION_MODEL)
  const patient = await unloadRace(svc, TRANSCRIPTION_MODEL)
  expect(Result.isSuccess(patient)).toBe(true)
}, 30_000)
