// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * sd-server's images, tts-server's speech and whisper-server's transcription.
 * - An image prompt containing "fake:slow-image" takes 1.5 s; leaving first is logged.
 * - A transcription prompt containing "fake:slow" takes 3 s.
 * - Speech: "fake:busy" is a 503, "fake:slow" takes 400 ms, "fake:cut" runs into the frame cap.
 */
import { crc32, deflateSync } from "node:zlib"
import { body, crash, form, type Handler, json, noteCancelled, str, text } from "./wire.ts"

const chunk = (type: string, data: Uint8Array) => {
  const typed = Buffer.concat([Buffer.from(type), data])
  const frame = Buffer.alloc(typed.length + 8)
  frame.writeUInt32BE(data.length, 0)
  typed.copy(frame, 4)
  frame.writeUInt32BE(crc32(typed), typed.length + 4)
  return frame
}

/**
 * A real 64x64 picture a browser can decode, warm and quiet so it does not out-shout the page, its
 * colors following the seed, with sd-server's "parameters" text that the seed is read from.
 */
const png = (prompt: string, seed: bigint) => {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(64, 0)
  header.writeUInt32BE(64, 4)
  header.set([8, 2], 8) // 8-bit RGB
  const tint = Number((((seed * 37n) % 48n) + 48n) % 48n)
  const rows = Buffer.alloc(64 * (1 + 64 * 3))
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const color = [180 + (tint >> 1) + (x >> 1), 160 + Math.floor(tint / 3) + (y >> 1), 130 + (tint >> 2)]
      rows.set(color, y * 193 + 1 + x * 3)
    }
  }
  const parameters = `parameters\0${prompt}\nSteps: 4, Seed: ${seed}, Size: 256x256, SDCPP: {"seed":${seed}}`
  return Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    chunk("IHDR", header),
    chunk("tEXt", Buffer.from(parameters)),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", new Uint8Array())
  ]).toString("base64")
}

/** n images with seeds base + i, where the base is the prompt's seed or 42. */
const paint = async (request: Request, prompt: string, n: number) => {
  const failure = crash(prompt)
  if (failure !== undefined) return failure
  if (prompt.includes("fake:slow-image")) {
    await Bun.sleep(1500)
    if (request.signal.aborted) {
      noteCancelled()
      return text("")
    }
  }
  const base = BigInt(/<sd_cpp_extra_args>.*"seed":(\d+).*<\/sd_cpp_extra_args>/.exec(prompt)?.[1] ?? 42)
  const data = Array.from({ length: Math.max(n, 1) }, (_, i) => ({ b64_json: png(prompt, base + BigInt(i)) }))
  return json({ created: Math.floor(Date.now() / 1000), data })
}

export const images = {
  generate: (async (request) => {
    const req = await body(request)
    return paint(request, str(req["prompt"]), Number.isInteger(req["n"]) ? (req["n"] as number) : 0)
  }) satisfies Handler,
  edit: (async (request) => {
    const field = await form(request)
    return paint(request, field("prompt"), Math.trunc(Number(field("n"))) || 0)
  }) satisfies Handler
}

const MAX_FRAMES = 256
const FRAME_SAMPLES = 1920

/** A quiet tone that swells and fades, so a drawn waveform has a shape to show. */
const tone = (samples: number) => {
  const pcm = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i++) {
    const swell = Math.abs(Math.sin(i / 9000))
    pcm.writeInt16LE(Math.trunc(swell * 8000 * Math.sin(i / 8)), i * 2)
  }
  return pcm
}

/**
 * As long as the real server speaks: prose takes about 0.7 frames a character and digits far more, so
 * a long list of numbers runs into the frame cap and is cut with a normal 200.
 */
export const speech: Handler = async (request) => {
  const input = str((await body(request))["input"])
  const failure = crash(input)
  if (failure !== undefined) return failure
  if (input.includes("fake:busy")) return new Response(null, { status: 503 })
  if (input.includes("fake:slow")) await Bun.sleep(400)
  let tenths = 0
  for (const c of input) tenths += /[\p{Nd},]/u.test(c) ? 20 : 7
  const frames = input.includes("fake:cut") ? MAX_FRAMES : Math.min(Math.max(Math.floor(tenths / 10), 1), MAX_FRAMES)
  return new Response(tone(frames * FRAME_SAMPLES), {
    headers: { "content-type": "application/octet-stream", "x-audio-format": "s16le", "x-sample-rate": "24000" }
  })
}

/** A fixed transcript in the format asked for. A translation says so in its text. */
export const transcription: Handler = async (request) => {
  const field = await form(request)
  const failure = crash(field("prompt"))
  if (failure !== undefined) return failure
  if (field("prompt").includes("fake:slow")) await Bun.sleep(3000)
  const lines = [
    field("translate") === "true" ? "Translated: the harbor was quiet." : "The harbor was quiet this morning.",
    "A few gulls circled above the boats.",
    "Nobody seemed in a hurry."
  ]
  const all = lines.map((line) => ` ${line}`).join("")
  const format = field("response_format")
  if (format === "text") return text(all)
  if (format !== "verbose_json") return text(JSON.stringify({ text: all }) + "\n")
  const segments = lines.map((line, id) => ({ end: (id + 1) * 1.2, id, start: id * 1.2, text: ` ${line}` }))
  return text(JSON.stringify({ duration: 3.6, language: "en", segments, task: "transcribe", text: all }) + "\n")
}
