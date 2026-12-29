// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Recordings in Chat, with a browser and a transcription model that are made up. Real sound is read in test/browser. */
import { beforeEach, describe, expect, test } from "bun:test"
import { MemoryStorage, script, useGlobals } from "./support.ts"

const { clock, linesOf, loses, pauseIn, quietest } = await script("read-recording")
const { readAttachments } = await script("chat-files")
const globals = useGlobals()

const RATE = 16_000
const realTimeout = setTimeout
type Segment = { start: number; end: number; text: string }
const said = (start: number, end: number, text: string): Segment => ({ start, end, text })

/** Each second's samples hold its number, so that the model can tell which piece it was sent. */
const channel = (seconds: number, side = 0) =>
  Float32Array.from({ length: Math.round(seconds * RATE) }, (_, i) => (Math.floor(i / RATE) + 1 + side) / 8192)

let seconds: number
let stated: number
/** What the file says once the player has jumped to its end. */
let atEnd: number | undefined
let channels: Array<Float32Array> | undefined
let pieces: Array<[from: number, seconds: number]>
/** What the model says of the sound between two times. */
let hears: (from: number, to: number) => ReadonlyArray<Segment> | Error

beforeEach(() => {
  ;[seconds, stated, atEnd, channels, pieces, hears] = [100, 100, undefined, undefined, [], () => []]
  globals({
    Audio: class {
      duration = stated
      onloadedmetadata = (_: { type: string }) => {}
      ondurationchange = (_: { type: string }) => {}
      removeAttribute() {}
      set src(_: string) {
        queueMicrotask(() => this.onloadedmetadata({ type: "loadedmetadata" }))
      }
      set currentTime(_: number) {
        if (atEnd !== undefined) this.duration = atEnd
        queueMicrotask(() => this.ondurationchange({ type: "durationchange" }))
      }
    },
    OfflineAudioContext: class {
      async decodeAudioData() {
        if (seconds < 0) throw new Error("raw")
        const data = channels ?? [channel(seconds)]
        return { length: data[0]!.length, numberOfChannels: data.length, getChannelData: (i: number) => data[i] }
      }
    },
    fetch: async (path: string, init: RequestInit) => {
      if (path.endsWith("/models")) {
        const model = (kind: string, displayName: string, storageEstimateGb: number) => ({
          catalog: { kind, displayName, memory: { storageEstimateGb }, features: [], inputModalities: [] }
        })
        return Response.json({ data: [model("stt", "Large", 2), model("stt", "Small", 1), model("llm", "Tiny", 0.1)] })
      }
      init.signal?.throwIfAborted()
      const form = init.body as FormData
      expect([form.get("model"), form.get("language"), form.get("response_format")]).toEqual([
        "ears",
        "auto",
        "verbose_json"
      ])
      const samples = new DataView(await (form.get("file") as File).arrayBuffer())
      const from = Math.round(samples.getInt16(44, true) / 4) - 1
      const length = (samples.byteLength - 44) / 2 / RATE
      pieces.push([from, Math.round(length)])
      const heard = hears(from, from + length)
      if (heard instanceof Error)
        return Response.json({ error: { message: heard.message } }, { status: Number(heard.cause ?? 500) })
      return Response.json({ segments: heard.map((s) => ({ ...s, start: s.start - from, end: s.end - from })) })
    }
  })
})

/**
 * From now on, waits of `ms` pass at once. Gives how many were asked for. Other code in this process may ask for
 * some too, so a test can count on there being one, but not on there being no more.
 */
const skipWaits = (ms: number) => {
  let asked = 0
  const quick = (done: () => void, wait?: number) => {
    if (wait === ms) asked++
    return realTimeout(done, wait === ms ? 1 : wait)
  }
  globals({ setTimeout: quick })
  return () => asked
}

/** A model that hears a sentence every ten seconds. */
const steady = (from: number, to: number) => {
  const heard: Array<Segment> = []
  for (let at = Math.ceil(from / 10) * 10; at < to; at += 10) heard.push(said(at, at + 4, `Said at ${at}, and more.`))
  return heard
}

const model = { id: "m", name: "Qwen", inputs: ["text"], context: 32_768 }
const chat = { chat: {}, storage: new MemoryStorage(), instructions: "" }
const file = (name = "talk.m4a", type = "") => new File(["sound"], name, { type })
const attach = (options: object = {}, given = file(), who: object = model) =>
  readAttachments([given], who, [], { hears: "ears", chat, ...options })

test("a recording is written out in parts, with the times of the recording", async () => {
  hears = steady
  const seen: Array<string> = []
  const onProgress = (...at: Array<any>) => seen.push(`${at.slice(0, 4).join("|")} ${at[4].doing}`)
  const { added, notes } = await attach({ onProgress })
  expect(pieces).toEqual([
    [0, 45],
    [45, 55]
  ])
  const [{ name, kind, size, text }] = added
  expect([name, kind, size]).toEqual(["talk.m4a (transcript)", "text", new TextEncoder().encode(text).byteLength])
  expect(text).toStartWith("[A transcript of a recording that is 1:40 long, written by a speech recognition model.")
  expect(text).toContain("It can get words, names and numbers wrong. It holds only words, not who says them")
  expect(text).toContain("\n\n[0:00] Said at 0, and more.\n[0:10] Said at 10, and more.")
  expect(text).toContain("\n[1:30] Said at 90, and more.")
  expect(notes).toEqual([
    "talk.m4a was written out by a speech recognition model. It can get words, names and numbers wrong, and holds only words: not who says them, nor tone, music or other sounds. Check what matters in the recording itself."
  ])
  expect(seen).toEqual([
    "talk.m4a||| Writing out",
    "talk.m4a|0:00|1:40| Writing out",
    "talk.m4a|0:45|1:40| Writing out"
  ])
})

test("both sides of a stereo recording are heard", async () => {
  // Either side alone would seem to be from another time.
  channels = [channel(100, -2), channel(100, 2)]
  hears = steady
  await attach()
  expect(pieces[1]).toEqual([45, 55])
})

test("a sentence that got the time from before a pause is heard again without the pause", async () => {
  seconds = 58
  // Whisper hears both sides of the pause as one, unless only one side is in the piece.
  hears = (from, to) => {
    const before = from < 5 ? [said(1, 3, "Before.")] : []
    const after = to > 52 ? [said(50, 52, "After it.")] : []
    return before.length && after.length ? [said(1, 52, "Before. After it.")] : [...before, ...after]
  }
  const { added } = await attach()
  expect(added[0].text).toEndWith("\n\n[0:01] Before.\n[0:50] After it.")
})

test("a sentence said again and again is heard once, and stays", async () => {
  seconds = 50
  hears = () => [1, 2, 3, 4].map((n) => said(n * 2, n * 2 + 2, "How much is it?"))
  expect((await attach()).added[0].text).toEndWith("How much is it? How much is it? How much is it? How much is it?")
  expect(pieces.length).toBe(1)
})

describe("hearing a part again never costs words without a word about it", () => {
  // Heard as a whole, all is there, with a pause inside. Heard in pieces, the second one comes to nothing or little.
  const whole = said(1, 40, "Carry me home. The winter took the letters.")
  test.each<[string, string, string]>([
    ["what was heard first stays", "", "Carry me home. The winter took the letters."],
    ["also when the pieces hold more words, but fewer different ones", "home home home home home home", whole.text],
    [
      "and the second when it holds more",
      "Nobody came to see our boat today at all.",
      "Carry me home. Nobody came to see our boat today at all."
    ]
  ])("%s", async (_, later, kept) => {
    seconds = 45
    hears = (from, to) =>
      to - from > 40
        ? [whole, said(41, 44, "We listened again.")]
        : from < 1
          ? [said(1, 3, "Carry me home.")]
          : later
            ? [said(from + 1, from + 6, later)]
            : []
    const { added, notes } = await attach()
    const text = added[0].text.split("\n\n")[1].replaceAll(/\n\[\d+:\d\d\] /g, " ")
    expect(text).toStartWith(`[0:01] (words and times are uncertain until 0:45) ${kept}`)
    expect(notes[1]).toStartWith("What is written from 0:01 to 0:45 of talk.m4a is uncertain:")
  })

  test("one mark stands for those inside it", async () => {
    seconds = 45
    // The second half is heard differently, with more words, and in pieces it comes to nothing: both are uncertain.
    hears = (from, to) =>
      to - from > 40
        ? [said(1, 44, "One two three four five six.")]
        : from < 1
          ? [said(1, 3, "One.")]
          : to - from > 15
            ? [said(from, to, "Seven eight nine ten eleven twelve thirteen.")]
            : []
    const { added, notes } = await attach()
    expect(added[0].text).toEndWith(" One.\n[0:25] Seven eight nine ten eleven twelve thirteen.")
    expect(added[0].text.match(/uncertain/g).length).toBe(1)
    expect(notes[1]).toStartWith("What is written from 0:01 to 0:45 of talk.m4a is uncertain")
  })

  test("a word heard differently is no loss, and one that is gone is", () => {
    const words = (text: string) => text.split(" ")
    const heard = words("the flour is here no no no")
    expect(loses(heard, words("the flower is here no no no"))).toBe(false)
    expect(loses(heard, words("and the flour is here no no no"))).toBe(false)
    expect(loses(heard, words("the flour is here no no"))).toBe(true)
    expect(loses(heard, words("the is here no no no"))).toBe(true)
    expect(loses(heard, words("we all went home by bus no no no"))).toBe(true)
    expect(loses(heard, [])).toBe(true)
  })
})

test("a part that fails keeps what was written, and says from where it is missing", async () => {
  hears = (from, to) => (from ? new Error("The model is busy.") : steady(from, to))
  const { added, notes } = await attach()
  expect(added[0].text).toContain("Only the first 0:45 is here.")
  expect(notes[1]).toBe(
    "Only the first 0:45 of talk.m4a was written out, of 1:40. The model is busy. To try again, remove the file and attach it once more."
  )
  hears = () => new Error("The model is busy.")
  await expect(attach()).rejects.toThrow("The model is busy.")
  expect(pieces.length).toBe(3)
})

test.each([429, 502, 503])(
  "a part that fails with %d, which passes, is asked for once more after a few seconds",
  async (cause) => {
    let failures = 1
    let waited = () => 0
    hears = (from, to) => {
      if (!from || failures-- <= 0) return steady(from, to)
      waited = skipWaits(5000)
      return new Error("Restarting.", { cause })
    }
    expect((await attach()).added[0].text).toContain("[1:30] Said at 90")
    expect(pieces.map(([from]) => from)).toEqual([0, 45, 45])
    expect(waited()).toBeGreaterThan(0)
    failures = 2
    expect((await attach()).notes[1]).toContain("Only the first 0:45 of talk.m4a was written out, of 1:40. Restarting.")
  }
)

test("Cancel also ends the wait before the second try", async () => {
  const controller = new AbortController()
  hears = () => {
    queueMicrotask(() => realTimeout(() => controller.abort(new Error("cancelled")), 5))
    return new Error("Restarting.", { cause: 503 })
  }
  await expect(attach({ signal: controller.signal })).rejects.toThrow("cancelled")
  expect(pieces.length).toBe(1)
})

describe("several files at once", () => {
  const broken = () => file("broken.xyz")
  test("one that can't be used doesn't cost the others, and is named with the reason", async () => {
    hears = steady
    const files = [file(), broken(), new File(["plain"], "notes.txt")]
    const { added, notes } = await readAttachments(files, model, [], { hears: "ears", chat })
    expect(added.map((a: { name: string }) => a.name)).toEqual(["talk.m4a (transcript)", "notes.txt"])
    expect(notes[0]).toStartWith("broken.xyz wasn’t attached. Choose a PDF,")
    expect(notes[1]).toStartWith("talk.m4a was written out")
  })

  test("when none can be used, each reason is said", async () => {
    await expect(readAttachments([broken(), new File([], "empty.txt")], model, [])).rejects.toThrow(
      /^broken\.xyz wasn’t attached\. .* empty\.txt wasn’t attached\. empty\.txt: choose a nonempty file/
    )
  })

  test("Cancel attaches none of them", async () => {
    const controller = new AbortController()
    hears = () => {
      controller.abort(new Error("cancelled"))
      return []
    }
    const files = [new File(["plain"], "notes.txt"), file()]
    const reading = readAttachments(files, model, [], { hears: "ears", chat, signal: controller.signal })
    await expect(reading).rejects.toThrow("cancelled")
  })
})

describe("a file that doesn't say how long it is", () => {
  const large = () => Object.defineProperty(file("memo.webm"), "size", { value: 21 * 1024 * 1024 })
  test.each([Infinity, Number.NaN, 0])("(%d) is asked by a jump to its end", async (unknown) => {
    ;[stated, atEnd] = [unknown, 3 * 3600]
    globals({ OfflineAudioContext: undefined }) // it is not unpacked
    await expect(attach({}, large())).rejects.toThrow("memo.webm is 3:00:00 long.")
  })

  describe("or is MP3 or AAC, whose length a browser only guesses,", () => {
    const starts = { "raw AAC": [0xff, 0xf1, 0x50], "raw MP3": [0xff, 0xfb, 0x90], "MP3 with tags": [0x49, 0x44, 0x33] }
    test.each(Object.entries(starts))("is unpacked when it seems too long: %s", async (_, start) => {
      const guessed = new File([new Uint8Array(start)], "memo.aac")
      ;[stated, seconds] = [40_885, 100]
      hears = steady
      expect((await attach({}, guessed)).added[0].text).toContain("is 1:40 long")
      pieces = []
      const large = Object.defineProperty(guessed, "size", { value: 21 * 1024 * 1024 })
      await expect(attach({}, large)).rejects.toThrow("memo.aac seems to be 11:21:25 long")
      expect(pieces).toEqual([])
    })

    test("is read to its end when it is longer than it seems", async () => {
      stated = 5
      hears = steady
      const { added, notes } = await attach()
      expect(added[0].text).toContain("[1:30] Said at 90")
      expect(notes.length).toBe(1)
    })
  })

  test("and still doesn't then, is unpacked only when it is small", async () => {
    stated = Infinity
    hears = steady
    skipWaits(30_000)
    await expect(attach({}, large())).rejects.toThrow("can’t tell how long memo.webm is without unpacking all of it")
    expect(pieces).toEqual([])
    skipWaits(5000)
    expect((await attach({}, file("memo.webm"))).added.length).toBe(1)
  })
})

describe("a recording with more words than there is room for", () => {
  test("is told of at once, and attached as far as it fits", async () => {
    ;[seconds, stated] = [1500, 1500]
    hears = (from, to) => steady(from, to).map((s) => ({ ...s, text: "Many words in a row. ".repeat(7) }))
    const hints: Array<string> = []
    const { added, notes } = await attach({ onProgress: (...at: Array<any>) => hints.push(at[4].hint) }, file(), {
      ...model,
      context: 8192
    })
    expect(hints[1]).toBe("There is room for about the first 13 minutes.")
    const end = /^Only the first (\d+:\d\d) of talk.m4a was attached, of 25:00\. More doesn’t fit in a chat with Qwen\./
    const [, until] = end.exec(notes[1])!
    expect(added[0].text).toContain(`Only the first ${until} is here.`)
    // It ends early, rather than after listening to all of it.
    expect(pieces.at(-1)![0]).toBeLessThan(1400)
    expect(added[0].size).toBeGreaterThan(10_000)
    expect(added[0].size).toBeLessThan(13_500)
  })

  test("is refused before it is read when the chat's other files left no room", async () => {
    await expect(attach({ chat: { ...chat, instructions: "word ".repeat(20_000) } })).rejects.toThrow(
      "This chat has no room left for talk.m4a."
    )
    expect(pieces).toEqual([])
  })
})

test.each<[string, () => void, string]>([
  [
    "is too long, by its header",
    () => (stated = 5401),
    "talk.m4a is 1:30:01 long. A recording can be up to 90 minutes."
  ],
  [
    "is too long, though it doesn't say so",
    () => {
      skipWaits(5000)
      ;[stated, seconds] = [Infinity, 5401]
    },
    "is 1:30:01 long"
  ],
  ["can't be decoded", () => (seconds = -1), "This browser can’t read the sound in talk.m4a."],
  ["has no speech", () => {}, "No speech was heard in talk.m4a, so there is nothing to attach."]
])("one that %s is refused with the reason", async (_, arrange, why) => {
  // The decoder's length is all that counts here, so nothing this long is made.
  const length = () => Math.round(seconds * RATE)
  arrange()
  if (seconds > 5000) {
    globals({
      OfflineAudioContext: class {
        decodeAudioData = async () => ({ length: length(), numberOfChannels: 1, getChannelData: () => [] })
      }
    })
  }
  await expect(attach()).rejects.toThrow(why)
})

test("Cancel stops it", async () => {
  const controller = new AbortController()
  hears = (from, to) => {
    controller.abort(new Error("cancelled"))
    return steady(from, to)
  }
  await expect(attach({ signal: controller.signal })).rejects.toThrow("cancelled")
  expect(pieces.length).toBe(1)
})

test("without a transcription model, what to do is said", async () => {
  await expect(attach({ hears: "" })).rejects.toThrow(
    "Get one under Models, such as Small, or ask whoever runs LocalBase."
  )
  await expect(attach({ hears: undefined })).rejects.toThrow("your role here can’t use one")
})

test("a recording is known by its name or its type, and a TypeScript file isn't one", async () => {
  hears = steady
  for (const given of [file("a.MP3"), file("memo", "audio/x-m4a"), file("clip.mov", "video/quicktime")])
    expect((await attach({}, given)).added[0].name).toEndWith(" (transcript)")
  const { added } = await attach({}, new File(["let a = 1"], "a.ts", { type: "video/mp2t" }))
  expect(added[0].text).toBe("let a = 1")
})

test("lines begin after a pause and about every 15 seconds, and long silences are told of", () => {
  const sentences = [0, 5, 10, 15].map((at) => said(at, at + 5, `At ${at}, words that fill five seconds.`))
  const { text, silent } = linesOf(
    [...sentences, said(23, 25, "Late."), said(100, 101, "On."), said(101, 102, "On")],
    3700
  )
  expect(text.split("\n")).toEqual([
    "[0:00] At 0, words that fill five seconds. At 5, words that fill five seconds. At 10, words that fill five seconds.",
    "[0:15] At 15, words that fill five seconds.",
    "[0:23] Late.",
    "[0:25] (no speech heard until 1:40)",
    "[1:40] On. On",
    "[1:42] (no speech heard until 1:01:40)"
  ])
  expect(silent).toEqual([
    [25, 100],
    [102, 3700]
  ])
})

test("a segment that lasts longer than its words hides a pause, so the next one begins a line", () => {
  const { text } = linesOf([said(0, 5, "Yes."), said(5, 7, "Fine."), said(7, 9, "Good.")], 9)
  expect(text).toBe("[0:00] Yes.\n[0:05] Fine. Good.")
})

test("where to cut: a long pause inside a segment, and the quietest place", () => {
  expect(pauseIn(said(0, 7, "Words that are said rather slowly"))).toBeUndefined()
  const { from, to } = pauseIn(said(0, 80, "Before. After it."))
  expect([from > 2, to < 78, from < to]).toEqual([true, true, true])
  // Chinese and Japanese take longer to say than they look, and so do numbers.
  for (const slow of ["港は静かでした。港は静かでした。", "0644 127 799"])
    expect(pauseIn(said(0, 7, slow))).toBeUndefined()
  expect(pauseIn(said(0, 5, "Yes."))).toBeDefined()
  const loud = Float32Array.from({ length: RATE * 4 }, (_, i) => (i > RATE * 2.5 && i < RATE * 3 ? 0.01 : 0.5))
  expect(quietest(loud)).toBeCloseTo(2.75, 0)
  expect([clock(59.9), clock(3600)]).toEqual(["0:59", "1:00:00"])
})
