// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Speech made part by part from a script, and transcripts. */
import { describe, expect, test } from "bun:test"
import { words } from "../../src/web/funcs.ts"
import { notesOf } from "../../src/web/labruns.ts"
import {
  SPEECH_EDGE_KEEP,
  SPEECH_PART_FRAMES,
  SPEECH_PART_LIMIT,
  SPEECH_PART_PAUSE,
  SPEECH_PEAKS,
  SPEECH_SCRIPT_LIMIT,
  joinWAV,
  parseWAV,
  partFrames,
  shapeEdges,
  splitScript,
  wavePeaks
} from "../../src/web/labspeech.ts"
import { correctedText, segment, transcriptSRT, transcriptVTT } from "../../src/web/labtranscript.ts"
import { type Reply, bytes, computer, expectText, openApp } from "./harness.ts"

const RATE = 24000
const FORMAT = { Channels: 1, Bits: 16, Rate: RATE }

const wav = (samples: ReadonlyArray<number>, rate = RATE): Uint8Array => {
  const file = Buffer.alloc(44 + samples.length * 2)
  file.write("RIFF", 0)
  file.writeUInt32LE(36 + samples.length * 2, 4)
  file.write("WAVEfmt ", 8)
  file.writeUInt32LE(16, 16)
  file.writeUInt16LE(1, 20)
  file.writeUInt16LE(1, 22)
  file.writeUInt32LE(rate, 24)
  file.writeUInt32LE(rate * 2, 28)
  file.writeUInt16LE(2, 32)
  file.writeUInt16LE(16, 34)
  file.write("data", 36)
  file.writeUInt32LE(samples.length * 2, 40)
  samples.forEach((s, i) => file.writeInt16LE(s, 44 + i * 2))
  return new Uint8Array(file)
}

const samplesOf = (pcm: Uint8Array) =>
  Array.from({ length: pcm.length / 2 }, (_, i) => Buffer.from(pcm).readInt16LE(i * 2))

const ok = <A extends object>(x: A | { error: string }): A => {
  if ("error" in x) throw new Error(x.error)
  return x
}

describe("splitting a script", () => {
  test.each([
    ["at sentences", "One. Two! Three?", 10, ["One. Two!", "Three?"]],
    ["not inside a number", "It costs 3.50 today.", 200, ["It costs 3.50 today."]],
    ["at Chinese sentences", "你好。今天很好。", 5, ["你好。", "今天很好。"]],
    ["to nothing when it is blank", "  \n ", 50, []]
  ])("breaks %s", (_, script, limit, parts) => {
    expect(splitScript(script, limit)).toEqual(parts)
  })

  test.each([
    ["words", `${"word ".repeat(30)}end, ${"more ".repeat(30)}`.trim()],
    ["numbers, which take long to say", Array.from({ length: 80 }, (_, i) => 1000 + i).join(", ")],
    ["lines", "First sentence here. Second, with a comma, and more words! Third?\nFourth line. ".repeat(5).trim()]
  ])("keeps every part of %s sayable, and loses nothing", (_, script) => {
    const parts = splitScript(script, SPEECH_PART_LIMIT)
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(SPEECH_PART_LIMIT)
      expect(partFrames(part)).toBeLessThanOrEqual(SPEECH_PART_FRAMES)
    }
    expect(words(parts.join(" "))).toEqual(words(script))
  })

  test("cuts even a word with nowhere to break", () => {
    expect(splitScript("x".repeat(120), 50).map((p) => p.length)).toEqual([50, 50, 20])
  })
})

describe("WAV", () => {
  test("parts are joined with a pause, whatever else their files hold", () => {
    const plain = wav([3])
    const list = new Uint8Array([...plain.slice(0, 36), ...bytes("LIST\x02\x00\x00\x00ab"), ...plain.slice(36)])
    const joined = ok(parseWAV(ok(joinWAV([wav([1, 2]), list])).audio))
    expect(joined.format).toEqual(FORMAT)
    const samples = samplesOf(joined.samples)
    expect([samples.length, samples[0], samples.at(-1)]).toEqual([3 + (SPEECH_PART_PAUSE / 1000) * RATE, 1, 3])
  })

  test.each([
    ["another rate", wav([1], 16000)],
    ["no WAV", bytes("nope")]
  ])("a part with %s is an error", (_, part) => {
    expect(joinWAV([wav([1]), part])).toHaveProperty("error")
  })

  test("a part loses the silence at its edges, and fades where it is cut", () => {
    const silence = new Array<number>(RATE).fill(0)
    const tone = new Array<number>(2400).fill(10000)
    const pcm = (...parts: Array<Array<number>>) => ok(parseWAV(wav(parts.flat()))).samples
    const kept = (SPEECH_EDGE_KEEP / 1000) * RATE
    expect(samplesOf(shapeEdges(pcm(silence, tone, silence), FORMAT, true, true))).toHaveLength(2400 + 2 * kept)
    const cut = samplesOf(shapeEdges(pcm(tone), FORMAT, false, true))
    expect([cut[50], Math.abs(cut.at(-1)!) < 100]).toEqual([10000, true])
  })

  test("a waveform's bars follow the loudest sample in each", () => {
    const samples = new Array<number>(SPEECH_PEAKS * 10).fill(0)
    samples[0] = 10000
    samples[samples.length - 1] = -20000
    const heights = wavePeaks(ok(parseWAV(wav(samples))).samples)!.map((bar) => bar.H)
    expect(heights).toHaveLength(SPEECH_PEAKS)
    expect(heights.at(-1)).toBe(heights[0]! * 2)
    expect(wavePeaks(new Uint8Array())).toBeUndefined()
  })
})

describe("speaking a script", () => {
  const SCRIPT = "A sentence that takes some room to say out loud, really. ".repeat(10).trim()

  /** Speech whose parts wait to be let through. */
  const openSpeech = (
    reply: (input: string) => Reply = () => ({ status: 200, headers: new Headers(), body: wav([1]) })
  ) => {
    const waiting: Array<() => void> = []
    let through = 0
    const app = openApp({
      api: {
        "POST /v1/audio/speech": async ({ json }) => {
          if (through-- <= 0) await new Promise<void>((resolve) => waiting.push(resolve))
          return reply(String(json.input))
        }
      }
    })
    const start = async (input = SCRIPT) => {
      const { body } = await app.post("/app/lab/speech", { model: "m", input, voice: "af_heart" })
      return { body, page: `/app/lab/speech/${/id="run-(sp[0-9a-f]+)"/.exec(body)?.[1]}` }
    }
    const until = async (page: string, met: (body: string) => boolean) => {
      for (let i = 0; i < 500; i++) {
        const { body } = await app.get(page, { "HX-Request": "true" })
        if (met(body)) return body
        await Bun.sleep(2)
      }
      throw new Error("the script never got there")
    }
    return {
      ...app,
      start,
      until,
      ended: (page: string) => until(page, (body) => !body.includes("data-poll")),
      let: (parts: number) => {
        through = parts
        for (const go of waiting.splice(0, parts)) {
          through--
          go()
        }
      }
    }
  }

  test("goes part by part, one script at a time, and serves what it made", async () => {
    const speech = openSpeech()
    const { body, page } = await speech.start()
    expectText(body, ["Making part 1 of"])
    expectText((await speech.start("hi")).body, ["One script at a time"])
    speech.let(20)
    const result = /\/app\/lab\/results\/[0-9a-f]{32}/.exec(await speech.ended(page))?.[0] ?? ""
    expect((await speech.get(result)).body).toStartWith("RIFF")
    const parts = speech.api.sent.map((s) => String(s.input))
    expect(parts.length).toBeGreaterThan(1)
    expect(words(parts.join(" "))).toEqual(words(SCRIPT))
    expect(speech.api.sent[0]).toMatchObject({ voice: "af_heart" })
  })

  test("says when the model cut a part short", async () => {
    const headers = new Headers({ "X-Localbase-Audio-Truncated": "true" })
    const speech = openSpeech(() => ({ status: 200, headers, body: wav([1]) }))
    speech.let(20)
    expectText(await speech.ended((await speech.start()).page), ["cut part of this short"])
  })

  test("keeps what was made when it is stopped", async () => {
    const speech = openSpeech()
    speech.let(1)
    const { page } = await speech.start()
    await speech.until(page, (body) => body.includes("Making part 2 of"))
    await speech.post(`${page}/stop`)
    expectText(await speech.ended(page), ["Stopped after part 1 of", "/app/lab/results/"])
  })

  test("shows the API's error, escaped", async () => {
    const speech = openSpeech(() => [500, { error: { message: "It <broke>." } }])
    speech.let(1)
    expectText(await speech.ended((await speech.start()).page), [`role="alert"`, "It &lt;broke&gt;.", "Try again"])
  })

  test("refuses a script past the limit rather than cutting it", async () => {
    const speech = openSpeech()
    expectText((await speech.start("x".repeat(SPEECH_SCRIPT_LIMIT + 1))).body, ["Nothing was cut"])
    expect(speech.api.changes).toEqual([])
  })
})

describe("a transcript", () => {
  const segments = [segment(0, 1.5, "One"), segment(3661.25, 3662, "二")]

  test("has web subtitles that keep what looks like markup as words", () => {
    expect(transcriptVTT([segment(0, 1, "a <b> & c --> d")])).toContain("\na &lt;b&gt; &amp; c --&gt; d\n")
  })

  test.each<[string, string, Array<string>, Array<string>, string]>([
    ["a changed line", "One two. Three", ["One two.", "Three"], ["One, two.", "Three"], "One, two. Three"],
    ["a line taken out", "One two three", ["One", "two", "three"], ["One", "", "three"], "One three"],
    [
      "lines that touch, as in Chinese",
      "你好。今天很好。",
      ["你好。", "今天很好。"],
      ["你们好。", "今天很好。"],
      "你们好。今天很好。"
    ],
    ["the same line twice", "No. No.", ["No.", "No."], ["No.", "Yes."], "No. Yes."],
    ["words that aren't the lines'", "Something else", ["One", "two"], ["One", "2"], "One 2"]
  ])("is corrected in place with %s", (_, text, before, after, want) => {
    expect(correctedText(text, before, after)).toBe(want)
  })
  test("has subtitles in both formats", () => {
    expect(transcriptSRT(segments)).toBe(
      "1\n00:00:00,000 --> 00:00:01,500\nOne\n\n2\n01:01:01,250 --> 01:01:02,000\n二\n\n"
    )
    expect(transcriptVTT(segments)).toStartWith("WEBVTT\n\n00:00:00.000 --> 00:00:01.500\nOne\n\n")
  })

  test.each([
    ["timed", "txt", 200],
    ["timed", "srt", 200],
    ["timed", "vtt", 200],
    ["untimed", "txt", 200],
    ["untimed", "srt", 404],
    ["nope", "txt", 404]
  ])("%s, downloaded as %s, is a %d", async (id, format, status) => {
    const app = openApp({ as: ["models:read"] })
    const notes = notesOf(app.ui)
    for (const name of ["timed", "untimed"]) notes.put("u", name, "talk.mp3")
    Object.assign(notes.items.get("timed")!.data, { text: "One", segments })
    notes.items.get("untimed")!.data.text = "One"
    const answer = await app.get(`/app/lab/runs/${id}/export?format=${format}`)
    expect(answer.status).toBe(status)
    if (status === 200) expect(answer.headers.get("Content-Disposition")).toContain(`"talk.${format}"`)
  })

  test.each([
    [undefined, "auto"],
    ["es", "es"]
  ])("is asked for in %p as %s", async (language, want) => {
    const app = openApp()
    await app.upload("/app/lab/transcribe", language === undefined ? {} : { language }, { file: ["a.wav", "RIFF"] })
    expect(app.api.last.text).toContain(`name="language"\r\n\r\n${want}\r\n`)
  })

  test.each([
    ["recording.wav", "No speech was heard. Check your microphone."],
    ["talk.wav", "No speech was heard in this file."]
  ])("of silence in %s says so", async (file, says) => {
    const direct = openApp({ api: { "POST /v1/audio/transcriptions": { text: "" } } })
    expectText((await direct.upload("/app/lab/transcribe", {}, { file: [file, "RIFF"] })).body, [says])

    const run = { id: "run_1", target: "/v1/audio/transcriptions", status: "queued" }
    const app = openApp({
      api: {
        "GET /_localbase/runs": ({ path }) =>
          path.endsWith("/result") ? { text: "", segments: [] } : path.endsWith("/run_1") ? run : { data: [run] },
        "POST /_localbase/runs/v1/": [202, run]
      }
    })
    await app.upload("/app/lab/transcribe", {}, { file: [file, "RIFF"] })
    run.status = "completed"
    for (let poll = 0; poll < 2; poll++)
      expectText((await app.get("/app/lab/runs/run_1")).body, [says], ["data-transcript", "every 2s", "alert"])
    expect(app.api.calls.filter((c) => c.path.endsWith("/result"))).toHaveLength(1)
  })
})

describe("a transcription model that left the catalog", () => {
  const using = async (stt: string, as?: ReadonlyArray<string>) => {
    const deps = await computer({ active: { stt } })
    return openApp({ ...deps, ...(as && { as }) })
  }
  const NOTICE = "Whisper Tiny (English) is no longer in the catalog."

  test.each(["/app/models", "/app/studio/transcribe"])("is named on %s, with a way to others", async (page) => {
    const { main } = await (await using("whisper-tiny-en-q8_0")).get(page)
    expectText(main, [NOTICE, `href="/app/models/get?filter=transcription"`])
    expectText((await (await using("whisper-base-q8_0")).get(page)).main, [], ["no longer in the catalog"])
  })

  test("is not named to someone who can't change it", async () => {
    const app = await using("whisper-tiny-en-q8_0", ["inference:transcription"])
    expectText((await app.get("/app/studio/transcribe")).main, [], [NOTICE])
  })
})
