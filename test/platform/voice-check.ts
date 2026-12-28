// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Runs the real whisper-server through a real gateway on this Mac, on a throwaway data directory: silence,
 * steady noise, a fluttering fan, whispers, quiet speech, names from context, times and another language.
 *
 *   bun test/platform/voice-check.ts [--model whisper-base-q8_0] [--models <dir>] [--port 28300]
 *
 * macOS speaks the recordings. It downloads the runtime and the model; --models names a `models` directory
 * whose files are copied instead.
 */
import * as fs from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { waitUntilServing, watchedProcesses } from "../browser/processes.ts"
import { REPO } from "../fixture.ts"
import { endRun, tempDir } from "../tempDirs.ts"

const { values: options } = parseArgs({
  options: {
    model: { type: "string", default: "whisper-base-q8_0" },
    models: { type: "string" },
    port: { type: "string", default: "28300" }
  }
})
const model = builtInCatalog().byId(options.model)
if (model?.kind !== "stt") throw new Error(`${options.model} is not a transcription model in the catalog`)

const RATE = 16_000
const scratch = tempDir("localbase-voice-check-")
const root = join(scratch, "root")
const log = join(scratch, "gateway.log")
const base = `http://127.0.0.1:${options.port}`
const processes = watchedProcesses(scratch)
const env = { ...process.env, HOME: join(scratch, "home") } as Record<string, string>
const command = ["src/main.ts", "--root", root]

const cli = (...args: ReadonlyArray<string>) => {
  const r = Bun.spawnSync([process.execPath, ...command, ...args], { cwd: REPO, env })
  if (r.exitCode !== 0) throw new Error(`local-base ${args.join(" ")}: ${r.stdout}${r.stderr}`)
}

const silence = (seconds: number) => Buffer.alloc(seconds * RATE * 2)
const noise = (seconds: number, loudest = 300) => {
  const samples = silence(seconds)
  // A fixed sequence, so every run hears the same.
  for (let i = 0, x = 1; i < samples.length; i += 2) {
    x = (x * 48271) % 2147483647
    samples.writeInt16LE((x % (loudest * 2)) - loudest, i)
  }
  return samples
}
/** A fan that flutters this many times a second, this deeply. `dull` is lower for a duller sound. */
const fan = (flutter: number, depth: number, dull: number, seed: number) => {
  const sound = new Float64Array(8 * RATE)
  for (let i = 0, x = seed, y = 0; i < sound.length; i++) {
    x = (x * 48271) % 2147483647
    y += dull * (x / 1073741823.5 - 1 - y)
    sound[i] = y * (1 + depth * Math.sin((2 * Math.PI * flutter * i) / RATE))
  }
  const loudness = Math.sqrt(sound.reduce((sum, v) => sum + v * v, 0) / sound.length)
  const samples = silence(8)
  // -32 dB, as loud as a fan in the room.
  sound.forEach((v, i) => samples.writeInt16LE(Math.round((v / loudness) * 823), i * 2))
  return samples
}
/** Mains hum: 50 Hz and its overtone. */
const hum = (seconds: number) => {
  const samples = silence(seconds)
  for (let i = 0; i < samples.length; i += 2) {
    const turn = (Math.PI * 100 * i) / 2 / RATE
    samples.writeInt16LE(Math.round(1200 * Math.sin(turn) + 600 * Math.sin(2 * turn)), i)
  }
  return samples
}
/** Speech from across a room: this much of its loudness, with a little hiss. */
const faint = (speech: Buffer, share: number) => {
  const samples = noise(Math.ceil(speech.length / 2 / RATE), 20)
  for (let i = 0; i + 1 < speech.length; i += 2) {
    samples.writeInt16LE(Math.round(samples.readInt16LE(i) + speech.readInt16LE(i) * share), i)
  }
  return samples
}
const spoken = (text: string, voice: string) => {
  const file = join(scratch, "say.wav")
  const said = Bun.spawnSync(["say", "-v", voice, "-o", file, `--data-format=LEI16@${RATE}`, text], { timeout: 60_000 })
  if (said.exitCode !== 0) throw new Error(`say: ${said.stderr}`)
  const wav = fs.readFileSync(file)
  return wav.subarray(wav.indexOf("data") + 8)
}
const wavOf = (...parts: ReadonlyArray<Buffer>) => {
  const data = Buffer.concat(parts)
  const header = Buffer.from("RIFF    WAVEfmt                     data    ", "latin1")
  header.writeUInt32LE(36 + data.length, 4)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(RATE, 24)
  header.writeUInt32LE(RATE * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

const transcribe = async (wav: Buffer, fields: Readonly<Record<string, string>> = {}) => {
  const form = new FormData()
  form.set("model", model.modelId)
  form.set("language", "auto")
  for (const [name, value] of Object.entries(fields)) form.set(name, value)
  form.set("file", new File([new Uint8Array(wav)], "a.wav"))
  const r = await fetch(`${base}/v1/audio/transcriptions`, { method: "POST", body: form })
  const body = await r.text()
  if (!r.ok) throw new Error(`${r.status} ${body}`)
  return body
}
const textOf = async (wav: Buffer, fields?: Readonly<Record<string, string>>) =>
  JSON.parse(await transcribe(wav, fields)).text as string

const rows: Array<{ check: string; result: string; heard: string }> = []
const check = async (what: string, run: () => Promise<readonly [holds: boolean, heard: string]>) => {
  const [holds, heard] = await run().catch((e: unknown) => [false, String(e)] as const)
  rows.push({ check: what, result: holds ? "ok" : "FAIL", heard: heard.replace(/\s+/g, " ").slice(0, 160) })
}

const NAMES = "Siobhan, Qwen, LocalBase, Vulkan."
/** Seconds of silence before the first sentence, and between the two. */
const FIRST = 3
const PAUSE = 5

try {
  cli("configure", "--defaults", "--no-create-key")
  const dir = join(root, "models", "stt")
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const { filename } of model.artifacts) {
    const have = join(options.models ?? "", "stt", filename)
    if (options.models !== undefined && fs.existsSync(have)) fs.copyFileSync(have, join(dir, filename))
  }
  cli("models", "install", model.modelId)
  const serve = ["--non-interactive", "serve", "--no-auth", "--install-missing", "--port", options.port]
  const flags = ["--runtime-port-base", String(Number(options.port) + 10)]
  const child = await processes.start(process.execPath, [...command, ...serve, ...flags], { logPath: log, env })
  await waitUntilServing(`${base}/health`, child, log)

  const nothing = { silence: wavOf(silence(6)), noise: wavOf(noise(6)) }
  for (const [name, wav] of Object.entries(nothing)) {
    // verbose_json is first: whisper-server has crashed on silence in it.
    for (const response_format of ["verbose_json", "json", "text", "srt", "vtt"]) {
      await check(`${name} is empty ${response_format}, with context`, async () => {
        const body = await transcribe(wav, { response_format, prompt: NAMES })
        const words = response_format.endsWith("json") ? JSON.parse(body).text : body.replace("WEBVTT", "").trim()
        return [words === "", body]
      })
    }
  }
  await check("half a minute of noise, and hum, are empty", async () => {
    const heard = [await textOf(wavOf(noise(30, 600))), await textOf(wavOf(hum(8)))]
    return [heard.every((text) => text === ""), JSON.stringify(heard)]
  })
  // Turbo hears words in each of these at a threshold of 0.15.
  await check("a fluttering fan is empty", async () => {
    const fans = [fan(2, 0.6, 0.05, 23757), fan(4, 0.3, 0.12, 47514), fan(6, 0.6, 0.12, 31676)]
    const heard: Array<string> = []
    for (const samples of fans) heard.push(await textOf(wavOf(samples)))
    return [heard.every((text) => text === ""), JSON.stringify(heard)]
  })
  const reminder = "Remind me to call the doctor tomorrow morning."
  // Each has to be heard, in words that every model gets right.
  await check("whispers are heard", async () => {
    const heard = [
      await textOf(wavOf(spoken(reminder, "Whisper"))),
      await textOf(wavOf(spoken("Please move the meeting to Thursday afternoon.", "Whisper"))),
      await textOf(wavOf(spoken("No, not that one.", "Whisper")))
    ]
    const right = [/doctor/i, /thursday afternoon/i, /\w/].every((words, i) => words.test(heard[i]!))
    return [right, heard.join(" | ")]
  })
  await check("a faint whisper and faint speech are heard", async () => {
    const heard = [
      await textOf(wavOf(faint(spoken(reminder, "Whisper"), 0.1))),
      await textOf(wavOf(faint(spoken(reminder, "Samantha"), 0.02)))
    ]
    return [heard.every((text) => /doctor/i.test(text)), heard.join(" | ")]
  })
  const sentence = spoken("I asked Siobhan whether Qwen runs in LocalBase with Vulkan.", "Samantha")
  await check("more names are spelled as in the context", async () => {
    const right = (text: string) =>
      ["Siobhan", "Qwen", "LocalBase", "Vulkan"].filter((name) => text.includes(name)).length
    const plain = await textOf(wavOf(sentence))
    const helped = await textOf(wavOf(sentence), { prompt: NAMES })
    return [right(helped) > right(plain) || right(plain) === 4, `${plain} -> ${helped}`]
  })
  const [one, two] = [spoken("The train leaves at noon.", "Samantha"), spoken("Bring a warm coat.", "Samantha")]
  // One cue may hold both sentences, so only the first start and the last end are sure.
  const end = FIRST + PAUSE + (one.length + two.length) / 2 / RATE
  await check("times are of the whole recording", async () => {
    const wav = wavOf(silence(FIRST), one, silence(PAUSE), two, silence(3))
    const srt = await transcribe(wav, { response_format: "srt" })
    const times = [...srt.matchAll(/(\d+):(\d+),(\d+)/g)].map(
      (m) => Number(m[1]) * 60 + Number(m[2]) + Number(m[3]) / 1000
    )
    const near = (time: number | undefined, seconds: number) => time !== undefined && Math.abs(time - seconds) <= 1
    return [near(times[0], FIRST) && near(times.at(-1), end), `said from ${FIRST} to ${end.toFixed(1)}: ${srt}`]
  })
  await check("another language, with English context", async () => {
    const heard = await textOf(wavOf(spoken("Mañana por la mañana vamos a la playa.", "Mónica")), { prompt: NAMES })
    return [/ma[ñn]ana/i.test(heard) && heard.includes("playa"), heard]
  })
  await check("another script, with English context", async () => {
    const heard = await textOf(wavOf(spoken("明日の朝、海に行きます。", "Kyoko")), { prompt: NAMES })
    return [heard.includes("海"), heard]
  })
} finally {
  await processes.stop()
  endRun()
}
console.table(rows)
process.exit(rows.length > 0 && rows.every((r) => r.result === "ok") ? 0 : 1)
