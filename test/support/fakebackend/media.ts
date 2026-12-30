// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * sd-server's images, tts-server's speech and whisper-server's transcription.
 * - An image prompt containing "fake:slow-image" takes 1.5 s; leaving first is logged.
 *   "fake:stalled-image" is never done: it waits for the client to leave, and logs that.
 * - A transcription prompt containing "fake:slow" takes 3 s.
 * - Speech: "fake:busy" is a 503, "fake:slow" takes 400 ms, "fake:cut" runs into the frame cap.
 * - A recording's file name says what is in it: "silence", which is a marker or the prompt repeated unless
 *   voice detection cuts it out; "marker", a marker that voice detection lets through; "echo", speech the
 *   prompt is heard in place of; or "japanese", which a prompt replaces with a stock phrase.
 */
import { crc32, deflateSync } from "node:zlib"
import { appendLine, body, crash, form, type Handler, json, noteCancelled, str, stringify, text } from "./wire.ts"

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
 * colors following the seed, with sd-server's "parameters" text: the seed is read from it, and it has the size
 * that was asked for.
 */
const png = (prompt: string, seed: bigint, size: string) => {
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
  const parameters = `parameters\0${prompt}\nSteps: 4, Seed: ${seed}, Size: ${size}, SDCPP: {"seed":${seed}}`
  return Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    chunk("IHDR", header),
    chunk("tEXt", Buffer.from(parameters)),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", new Uint8Array())
  ]).toString("base64")
}

/** n images with seeds base + i, where the base is the prompt's seed or 42. */
const paint = async (request: Request, prompt: string, n: number, size: string) => {
  const failure = crash(prompt)
  if (failure !== undefined) return failure
  if (prompt.includes("fake:stalled-image")) {
    const { signal } = request
    if (!signal.aborted) await new Promise((left) => signal.addEventListener("abort", left, { once: true }))
    noteCancelled()
    return text("")
  }
  if (prompt.includes("fake:slow-image")) {
    await Bun.sleep(1500)
    if (request.signal.aborted) {
      noteCancelled()
      return text("")
    }
  }
  const base = BigInt(/<sd_cpp_extra_args>.*"seed":(\d+).*<\/sd_cpp_extra_args>/.exec(prompt)?.[1] ?? 42)
  const data = Array.from({ length: Math.max(n, 1) }, (_, i) => ({ b64_json: png(prompt, base + BigInt(i), size) }))
  return json({ created: Math.floor(Date.now() / 1000), data })
}

export const images = {
  generate: (async (request) => {
    const req = await body(request)
    return paint(request, str(req["prompt"]), Number.isInteger(req["n"]) ? (req["n"] as number) : 0, str(req["size"]))
  }) satisfies Handler,
  edit: (async (request) => {
    const field = await form(request)
    return paint(request, field("prompt"), Math.trunc(Number(field("n"))) || 0, field("size"))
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

export const WHISPER_USAGE = `options:
  -sns,      --suppress-nst           [false  ] suppress non-speech tokens
  -sow,      --split-on-word          [false  ] split on word rather than on token
  -nlp,      --no-language-probabilities [false  ] exclude language probabilities from verbose_json output
             --vad                    [false  ] enable Voice Activity Detection (VAD)
  -vm FNAME, --vad-model FNAME        [       ] VAD model path
  -vt N,     --vad-threshold N        [0.50   ] VAD threshold for speech recognition
  -vp N,     --vad-speech-pad-ms N    [30     ] VAD speech padding (extend segments)`

const HARBOR = [
  "The harbor was quiet this morning.",
  "A few gulls circled above the boats.",
  "Nobody seemed in a hurry."
]
const TRANSLATED = ["Translated: the harbor was quiet.", ...HARBOR.slice(1)]

/** What is heard in a recording, by its file name. */
const heard = (recording: string, prompt: string, cutsSilence: boolean, translate: boolean): Array<string> => {
  if (recording.includes("silence")) return cutsSilence ? [] : prompt === "" ? ["[BLANK_AUDIO]"] : [prompt, prompt]
  if (recording.includes("marker")) return ["[BLANK_AUDIO]"]
  if (recording.includes("echo") && prompt !== "") return [prompt]
  if (recording.includes("japanese")) return [prompt === "" ? "港は静かでした。" : "ご視聴ありがとうございました。"]
  return translate ? TRANSLATED : HARBOR
}

const stamp = (seconds: number, mark: string) => `00:00:${seconds.toFixed(3).padStart(6, "0").replace(".", mark)}`

/** A transcript in the format asked for. */
export const transcription =
  (detectsVoice: boolean): Handler =>
  async (request) => {
    const data = await request.formData().catch(() => new FormData())
    const field = (name: string) => str(data.get(name))
    const texts = Object.fromEntries([...data.entries()].filter(([, value]) => typeof value === "string"))
    appendLine("GGML_FAKE_TRANSCRIPTION_LOG", stringify(texts))
    const failure = crash(field("prompt"))
    if (failure !== undefined) return failure
    if (field("prompt").includes("fake:slow")) await Bun.sleep(3000)
    const file = data.get("file")
    const recording = file instanceof File ? file.name : ""
    const cutsSilence = detectsVoice && field("vad") !== "false"
    const lines = heard(recording, field("prompt"), cutsSilence, field("translate") === "true")
    const segments = lines.map((line, id) => ({
      end: (id + 1) * 1.2,
      id,
      start: id * 1.2,
      text: ` ${line}`,
      words: [{ word: line, start: 0, end: 1 }]
    }))
    const all = segments.map((s) => s.text).join("")
    const format = field("response_format")
    if (format === "text") return text(all)
    if (format === "srt" || format === "vtt") {
      const mark = format === "srt" ? "," : "."
      const cues = segments.map(
        (s) =>
          `${format === "srt" ? `${s.id + 1}\n` : ""}${stamp(s.start, mark)} --> ${stamp(s.end, mark)}\n${s.text}\n\n`
      )
      return text((format === "vtt" ? "WEBVTT\n\n" : "") + cues.join(""))
    }
    if (format !== "verbose_json") return text(JSON.stringify({ text: all }) + "\n")
    return text(JSON.stringify({ duration: 3.6, language: "en", segments, task: "transcribe", text: all }) + "\n")
  }
