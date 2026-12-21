// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** labspeech_test.go and labtranscript_test.go: scripts cut into parts and joined, and transcripts' exports. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { Principal } from "../../src/auth/auth.ts"
import { fields } from "../../src/web/funcs.ts"
import { notesOf } from "../../src/web/labruns.ts"
import {
  SPEECH_BAR_MAX,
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
import {
  languageName,
  segment,
  subtitleTime,
  transcriptCaption,
  transcriptSRT,
  transcriptVTT
} from "../../src/web/labtranscript.ts"
import { answer, bodyJSON, get, plainUI, post } from "./harness.ts"

const runes = (s: string) => [...s].length

export const testWAV = (...samples: Array<number>): Uint8Array => {
  const b = new Uint8Array(44 + samples.length * 2)
  const v = new DataView(b.buffer)
  samples.forEach((s, i) => v.setInt16(44 + i * 2, s, true))
  b.set(new TextEncoder().encode("RIFF"), 0)
  v.setUint32(4, 36 + samples.length * 2, true)
  b.set(new TextEncoder().encode("WAVEfmt "), 8)
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true)
  v.setUint16(22, 1, true)
  v.setUint32(24, 24000, true)
  v.setUint32(28, 48000, true)
  v.setUint16(32, 2, true)
  v.setUint16(34, 16, true)
  b.set(new TextEncoder().encode("data"), 36)
  v.setUint32(40, samples.length * 2, true)
  return b
}

const int16At = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset, b.byteLength).getInt16(at, true)

const ok = <A extends object>(x: A | { error: string }): A => {
  if ("error" in x) throw new Error(x.error)
  return x
}

describe("labspeech", () => {
  test("TestSplitScript", () => {
    expect(splitScript("One. Two! Three?", 10).join("|")).toBe("One. Two!|Three?")
    expect(splitScript("It costs 3.50 today.", 200).length).toBe(1)
    const zh = splitScript("你好。今天很好。", 4)
    expect(zh.join("|") === "你好。|今天很好|。" || zh.length >= 2).toBe(true)
    const long = "word ".repeat(30) + "end, " + "more ".repeat(30)
    for (const part of splitScript(long, 50)) {
      expect(runes(part) > 0 && runes(part) <= 50).toBe(true)
      expect(part.startsWith("ord")).toBe(false)
    }
    for (const part of splitScript("x".repeat(120), 50)) expect(runes(part)).toBeLessThanOrEqual(50)
    const numbers = Array.from({ length: 80 }, (_, i) => String(1000 + i)).join(", ")
    const got = splitScript(numbers, SPEECH_PART_LIMIT)
    for (const part of got) {
      expect(partFrames(part)).toBeLessThanOrEqual(SPEECH_PART_FRAMES)
      expect(runes(part)).toBeLessThanOrEqual(90)
    }
    expect(got.join(" ")).toBe(numbers)
    const text = "First sentence here. Second, with a comma, and more words after it! Third?\nFourth line."
    expect(fields(splitScript(text, 30).join(" ")).join(" ")).toBe(fields(text).join(" "))
    expect(splitScript("  \n ", 50)).toEqual([])
  })

  test("TestJoinWAV", () => {
    const j = ok(joinWAV([testWAV(1, 2), testWAV(3)]))
    const pause = Math.trunc((SPEECH_PART_PAUSE / 1000) * 48000) & ~1
    expect(j.format.Rate).toBe(24000)
    expect(j.pcm.length).toBe(6 + pause)
    const back = ok(parseWAV(j.audio))
    expect(back.format).toEqual(j.format)
    expect(back.samples.length).toBe(j.pcm.length)
    expect(int16At(back.samples, back.samples.length - 2)).toBe(3)
    const other = testWAV(1)
    new DataView(other.buffer).setUint32(24, 16000, true)
    expect("error" in joinWAV([testWAV(1), other])).toBe(true)
    expect("error" in joinWAV([new TextEncoder().encode("nope")])).toBe(true)
    const extra = testWAV(7)
    const list = new Uint8Array([
      ...extra.slice(0, 36),
      ...new TextEncoder().encode("LIST\x02\x00\x00\x00ab"),
      ...extra.slice(36)
    ])
    expect(ok(parseWAV(list)).samples.length).toBe(2)
  })

  test("TestShapeEdges", () => {
    const format = { Channels: 1, Bits: 16, Rate: 24000 }
    const silence = new Array<number>(24000).fill(0)
    const tone = new Array<number>(2400).fill(10000)
    const make16 = (...parts: Array<Array<number>>) => ok(parseWAV(testWAV(...parts.flat()))).samples
    const keep = Math.trunc((SPEECH_EDGE_KEEP / 1000) * 24000) * 2
    expect(shapeEdges(make16(silence, tone, silence), format, true, true).length).toBe(tone.length * 2 + 2 * keep)
    expect(shapeEdges(make16(silence, tone), format, false, false).length).toBe((silence.length + tone.length) * 2)
    const cut = shapeEdges(make16(tone), format, false, true)
    const last = int16At(cut, cut.length - 2)
    expect(last <= 100 && last >= -100).toBe(true)
    expect(int16At(cut, 100)).toBe(10000)
    const original = make16(tone)
    shapeEdges(original, format, false, true)
    expect(int16At(original, original.length - 2)).toBe(10000)
    expect(shapeEdges(make16(silence), format, true, true).length).toBeLessThanOrEqual(2 * keep + 2)
  })

  test("TestWavePeaks", () => {
    const samples = new Array<number>(SPEECH_PEAKS * 10).fill(0)
    samples[0] = 10000
    samples[samples.length - 1] = -20000
    const bars = wavePeaks(ok(joinWAV([testWAV(...samples)])).pcm) ?? []
    expect(bars.length).toBe(SPEECH_PEAKS)
    expect(bars[SPEECH_PEAKS - 1]?.H).toBe(SPEECH_BAR_MAX)
    expect(bars[0]?.H).toBe(SPEECH_BAR_MAX / 2)
    expect(bars[5]?.H).toBe(2)
    expect(wavePeaks(new Uint8Array())).toBeUndefined()
  })

  test("TestSpeechJob", async () => {
    let inputs: Array<string> = []
    // The gate lets one part through per token; a part that is stopped stops waiting.
    let tokens = 0
    const waiters: Array<() => void> = []
    const give = (n: number) => {
      for (let i = 0; i < n; i++) {
        const w = waiters.shift()
        if (w !== undefined) w()
        else tokens++
      }
    }
    const take = (signal: AbortSignal) =>
      new Promise<void>((resolve) => {
        if (tokens > 0) {
          tokens--
          return resolve()
        }
        waiters.push(resolve)
        signal.addEventListener("abort", () => {
          const i = waiters.indexOf(resolve)
          if (i >= 0) waiters.splice(i, 1)
        })
      })
    let fail = ""
    let cut = false
    const u = plainUI({
      noAuth: true,
      call: (_p, _m, path, _ct, body) =>
        path !== "/v1/audio/speech"
          ? Effect.succeed(answer(200, `{"data":[]}`))
          : Effect.map(
              Effect.promise((signal) => take(signal)),
              () => {
                const input = String(bodyJSON(body).input)
                inputs.push(input)
                if (fail !== "" && input.includes(fail)) return answer(500, `{"error":{"message":"It broke."}}`)
                return {
                  status: 200,
                  headers: new Headers(cut ? { "X-Localbase-Audio-Truncated": "true" } : {}),
                  body: testWAV(1000, -2000)
                }
              }
            )
    })
    const script = "A sentence that takes some room to say out loud, really. ".repeat(10)
    const start = () => post(u, "/app/lab/speech", { model: "m", input: script, voice: "default" })
    const wait = async (started: string) => {
      const id = /id="run-(sp[0-9a-f]+)"/.exec(started)?.[1]
      for (let i = 0; i < 500; i++) {
        const w = await get(u, "/app/lab/speech/" + id, { "HX-Request": "true" })
        if (!w.body.includes("data-poll")) return w.body
        await Bun.sleep(5)
      }
      throw new Error("the script never ended")
    }

    // Runs part by part and says so; a second script waits.
    let w = await start()
    for (const want of ["Making part 1 of", "<progress", "it keeps going"]) expect(w.body).toContain(want)
    const w2 = await post(u, "/app/lab/speech", { model: "m", input: "hi", voice: "default" })
    expect(w2.body).toContain("One script at a time")
    give(20)
    let done = await wait(w.body)
    for (const want of ["/app/lab/results/", "<rect", "Make again"]) expect(done).toContain(want)
    const parts = inputs.length
    for (const input of inputs) expect(runes(input)).toBeLessThanOrEqual(SPEECH_PART_LIMIT)
    expect(fields(inputs.join(" ")).join(" ")).toBe(script.trim())
    expect(parts).toBeGreaterThanOrEqual(2)
    inputs = []
    cut = true

    // The API's cut flag is said in words.
    tokens = 0
    w = await start()
    give(20)
    expect(await wait(w.body)).toContain("cut part of this short")
    cut = false
    inputs = []
    tokens = 0

    // Stop: what was made stays.
    w = await start()
    give(1)
    const id = /id="run-(sp[0-9a-f]+)"/.exec(w.body)?.[1] ?? ""
    for (let i = 0; i < 500; i++) {
      if ((await get(u, "/app/lab/speech/" + id, { "HX-Request": "true" })).body.includes("Making part 2 of")) break
      await Bun.sleep(2)
    }
    await post(u, `/app/lab/speech/${id}/stop`, {})
    done = await wait(w.body)
    expect(done).toContain("Stopped after part 1 of")
    expect(done).toContain("/app/lab/results/")

    // A failure part way keeps what came before, and says where.
    inputs = []
    fail = "really"
    w = await start()
    give(1)
    done = await wait(w.body)
    for (const want of ["It broke.", `role="alert"`, "Try again"]) expect(done).toContain(want)

    // Past the limit nothing is cut silently.
    const over = await post(u, "/app/lab/speech", {
      model: "m",
      input: "x".repeat(SPEECH_SCRIPT_LIMIT + 1),
      voice: "default"
    })
    expect(over.body).toContain("Nothing was cut")
  })
})

describe("labtranscript", () => {
  test("TestSubtitleFormats", () => {
    const segments = [segment(0, 1.5, "One"), segment(3661.25, 3662, "二")]
    const srt = transcriptSRT(segments)
    expect(srt).toContain("1\n00:00:00,000 --> 00:00:01,500\nOne\n\n")
    expect(srt).toContain("2\n01:01:01,250 --> 01:01:02,000\n二\n\n")
    const vtt = transcriptVTT(segments)
    expect(vtt.startsWith("WEBVTT\n\n")).toBe(true)
    expect(vtt).toContain("00:00:00.000 --> 00:00:01.500\nOne\n\n")
    expect(subtitleTime(-1, ",")).toBe("00:00:00,000")
  })

  test("TestSegmentWords", () => {
    for (const [start, stamp, spoken] of [
      [0, "0:00", "0 seconds"],
      [1, "0:01", "1 second"],
      [65, "1:05", "1 minute 5 seconds"],
      [3661, "1:01:01", "61 minutes 1 second"]
    ] as const) {
      const s = segment(start, 0, "")
      expect([s.Stamp(), s.Spoken()]).toEqual([stamp, spoken])
    }
    expect([languageName("en"), languageName("english"), languageName("sv"), languageName("")]).toEqual([
      "English",
      "English",
      "Sv",
      ""
    ])
    expect(transcriptCaption("recording.wav")).toBe("Recording")
    expect(transcriptCaption("talk.mp3")).toBe("talk.mp3")
  })

  test("TestTranscriptExport", async () => {
    const p: Principal = { kind: "browser-session", id: "u", name: "", permissions: ["models:read"] }
    const u = plainUI({ signInEnabled: true, principal: () => Effect.succeed(p) })
    const notes = notesOf(u.ui)
    notes.put("u", "run_a", "talk.mp3")
    notes.put("u", "run_b", "plain.mp3")
    const a = notes.items.get("run_a")
    const b = notes.items.get("run_b")
    if (a === undefined || b === undefined) throw new Error("no notes")
    a.data.text = "One two"
    a.data.segments = [segment(0, 1, "One two")]
    b.data.text = "No times"
    for (const [format, want] of Object.entries({ txt: "One two\n", srt: "00:00:00,000", vtt: "WEBVTT" })) {
      const w = await get(u, "/app/lab/runs/run_a/export?format=" + format)
      expect(w.status).toBe(200)
      expect(w.body).toContain(want)
      expect(w.headers.get("Content-Disposition")).toContain("transcript." + format)
    }
    expect((await get(u, "/app/lab/runs/run_b/export?format=srt")).status).toBe(404)
    expect((await get(u, "/app/lab/runs/run_b/export?format=txt")).status).toBe(200)
    expect((await get(u, "/app/lab/runs/nope/export?format=txt")).status).toBe(404)
  })
})
