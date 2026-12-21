// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Speech studio (labspeech.go, DESIGN §22.19): a script longer than one request is cut at
 * sentence boundaries, made one part at a time on the gateway as the signed-in person, and joined
 * into one file. The job lives here rather than in the browser, so a reload loses nothing.
 */
import { randomBytes } from "node:crypto"
import { Deferred, Duration, Effect, Fiber } from "effect"
import * as Auth from "../auth/auth.ts"
import type { Principal } from "../auth/auth.ts"
import { type UI, apiError, goJSON } from "./core.ts"
import { fields } from "./funcs.ts"
import { type Req, type Res, httpError, queryEscape, serveContent, statusText } from "./http.ts"
import { labOutcome, ownerOf, results } from "./lab.ts"
import { type LabItemView, type LabNote, agoText, itemView, notesOf } from "./labruns.ts"

/** Runes in a script. */
export const SPEECH_SCRIPT_LIMIT = 5000
/** Stays under the API's 256 runes, and further under the frame cap a part full of digits can reach. */
export const SPEECH_PART_LIMIT = 200
/** A part's budget in frames (partFrames), under the runtime's cap of 256. */
export const SPEECH_PART_FRAMES = 200
export const SPEECH_JOB_TIMEOUT = 30 * 60 * 1000
/** The gap between joined parts, after each side's own silence is trimmed (ms). */
export const SPEECH_PART_PAUSE = 350
/** A sample this small is silence at a part's edge. */
const SPEECH_EDGE_QUIET = 64
/** Of that silence, kept each side (ms). */
export const SPEECH_EDGE_KEEP = 40
/** So an edge the model cut does not click (ms). */
const SPEECH_EDGE_FADE = 10
export const SPEECH_PEAKS = 64
/** The waveform's height. */
export const SPEECH_BAR_MAX = 24
const PREVIEW_CACHE_SIZE = 32
export const PREVIEW_SENTENCE = "Hello. This is how this voice sounds."

/** Go's unicode.IsSpace. */
const isSpace = (c: string): boolean => c !== "" && fields(c).length === 0
/** Go's unicode.IsDigit. */
const isDigit = (c: string): boolean => /^\p{Nd}$/u.test(c)

/** sentenceEnd reports a rune that ends a sentence. */
const sentenceEnd = (c: string): boolean => ".!?…。！？\n".includes(c)

/** partFrames estimates the frames a part takes to say. */
export const partFrames = (s: string): number => {
  let tenths = 0
  for (const c of s) tenths += isDigit(c) || c === "," ? 27 : 7
  return Math.trunc(tenths / 10)
}

/** fits says whether text can be one part. */
const fits = (s: string, limit: number): boolean => [...s].length <= limit && partFrames(s) <= SPEECH_PART_FRAMES

/** Go's strings.TrimSpace. */
const trimSpace = (s: string): string => {
  const r = [...s]
  let a = 0
  let b = r.length
  while (a < b && isSpace(r[a] as string)) a++
  while (b > a && isSpace(r[b - 1] as string)) b--
  return r.slice(a, b).join("")
}

/**
 * splitScript cuts text into parts of at most limit runes and SPEECH_PART_FRAMES: at sentence ends
 * where it can, then at a comma or semicolon, then at a space, and only for a run with no space at
 * all, in the middle.
 */
export const splitScript = (text: string, limit: number): Array<string> => {
  const sentences: Array<string> = []
  let cur: Array<string> = []
  const flush = () => {
    const s = trimSpace(cur.join(""))
    if (s !== "") sentences.push(s)
    cur = []
  }
  const runes = [...text]
  runes.forEach((c, i) => {
    cur.push(c)
    if (
      sentenceEnd(c) &&
      (i + 1 === runes.length || isSpace(runes[i + 1] as string) || (c.codePointAt(0) as number) >= 0x3000)
    )
      flush()
  })
  flush()
  const parts: Array<string> = []
  let part = ""
  const add = (s: string) => {
    if (part !== "" && !fits(part + " " + s, limit)) {
      parts.push(part)
      part = ""
    }
    part = part === "" ? s : part + " " + s
  }
  for (let s of sentences) {
    while (!fits(s, limit)) {
      const [head, rest] = cutLong([...s], limit)
      add(head)
      s = rest
    }
    add(s)
  }
  if (part !== "") parts.push(part)
  return parts
}

/** cutLong takes up to limit runes from a sentence too long for one part. */
const cutLong = (r: Array<string>, limitIn: number): [string, string] => {
  let limit = limitIn
  while (limit > 1 && !fits(r.slice(0, Math.min(limit, r.length)).join(""), limit)) limit--
  limit = Math.min(limit, r.length)
  let at = -1
  for (let i = limit - 1; i > Math.trunc(limit / 2) && at < 0; i--) {
    if (",;:，；：".includes(r[i] as string)) at = i + 1
  }
  for (let i = limit - 1; i > Math.trunc(limit / 2) && at < 0; i--) {
    if (isSpace(r[i] as string)) at = i + 1
  }
  if (at < 0) at = limit
  return [trimSpace(r.slice(0, at).join("")), trimSpace(r.slice(at).join(""))]
}

/** What a joined file needs to agree on. */
export interface WavFormat {
  readonly Channels: number
  readonly Bits: number
  readonly Rate: number
}

const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.slice(from, to))

/** parseWAV finds a PCM WAV's format and samples. */
export const parseWAV = (b: Uint8Array): { format: WavFormat; samples: Uint8Array } | { error: string } => {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength)
  let f: WavFormat = { Channels: 0, Bits: 0, Rate: 0 }
  if (b.length < 12 || ascii(b, 0, 4) !== "RIFF" || ascii(b, 8, 12) !== "WAVE") return { error: "not a WAV file" }
  for (let at = 12; at + 8 <= b.length;) {
    const id = ascii(b, at, at + 4)
    const size = view.getUint32(at + 4, true)
    const body = at + 8
    if (id === "fmt ") {
      if (size < 16 || body + 16 > b.length) return { error: "a short WAV header" }
      f = {
        Channels: view.getUint16(body + 2, true),
        Rate: view.getUint32(body + 4, true),
        Bits: view.getUint16(body + 14, true)
      }
    } else if (id === "data") {
      if (f.Rate === 0) return { error: "WAV samples before a format" }
      return { format: f, samples: b.slice(body, Math.min(body + size, b.length)) }
    }
    at = body + size + (size % 2)
  }
  return { error: "a WAV file without samples" }
}

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

/** joinWAV joins parts of one format, with a short pause between them. */
export const joinWAV = (
  parts: ReadonlyArray<Uint8Array>
): { audio: Uint8Array; format: WavFormat; pcm: Uint8Array } | { error: string } => {
  let first: WavFormat = { Channels: 0, Bits: 0, Rate: 0 }
  const pcm: Array<Uint8Array> = []
  for (let i = 0; i < parts.length; i++) {
    const p = parseWAV(parts[i] as Uint8Array)
    if ("error" in p) return p
    const f = p.format
    if (i === 0) first = f
    else if (f.Channels !== first.Channels || f.Bits !== first.Bits || f.Rate !== first.Rate) {
      return { error: "the parts have different formats" }
    }
    const bytesPerSecond = Math.trunc((f.Rate * f.Channels * f.Bits) / 8)
    const samples = shapeEdges(p.samples, f, i > 0, i < parts.length - 1)
    if (i > 0) pcm.push(new Uint8Array(Math.trunc((SPEECH_PART_PAUSE / 1000) * bytesPerSecond) & ~1))
    pcm.push(samples)
  }
  const data = concat(pcm)
  const h = new Uint8Array(44)
  const v = new DataView(h.buffer)
  h.set(new TextEncoder().encode("RIFF"), 0)
  v.setUint32(4, (36 + data.length) >>> 0, true)
  h.set(new TextEncoder().encode("WAVEfmt "), 8)
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true)
  v.setUint16(22, first.Channels, true)
  v.setUint32(24, first.Rate, true)
  v.setUint32(28, ((first.Rate * first.Channels * first.Bits) / 8) >>> 0, true)
  v.setUint16(32, ((first.Channels * first.Bits) / 8) & 0xffff, true)
  v.setUint16(34, first.Bits, true)
  h.set(new TextEncoder().encode("data"), 36)
  v.setUint32(40, data.length >>> 0, true)
  return { audio: concat([h, data]), format: first, pcm: data }
}

/**
 * shapeEdges prepares a part's joined edges: its own silence is trimmed, so every gap is the same
 * length, and the last moment fades, so an edge the model cut does not click. Only 16-bit audio is
 * touched, on a copy.
 */
export const shapeEdges = (samples: Uint8Array, f: WavFormat, head: boolean, tail: boolean): Uint8Array => {
  if (f.Bits !== 16 || f.Channels === 0 || f.Rate === 0) return samples
  const frame = 2 * f.Channels
  const count = (ms: number) => Math.trunc((ms / 1000) * f.Rate) * frame
  const view = new DataView(samples.buffer, samples.byteOffset, samples.byteLength)
  const loud = (at: number) => {
    const v = view.getInt16(at, true)
    return v > SPEECH_EDGE_QUIET || v < -SPEECH_EDGE_QUIET
  }
  let from = 0
  let to = samples.length & ~1
  if (head) {
    while (from < to && !loud(from)) from += 2
    from = Math.trunc(Math.max(0, from - count(SPEECH_EDGE_KEEP)) / frame) * frame
  }
  if (tail) {
    while (to > from && !loud(to - 2)) to -= 2
    to = Math.trunc(Math.min(samples.length & ~1, to + count(SPEECH_EDGE_KEEP)) / frame) * frame
  }
  const out = samples.slice(from, to)
  if (tail) {
    const ov = new DataView(out.buffer, out.byteOffset, out.byteLength)
    const fade = Math.min(count(SPEECH_EDGE_FADE), out.length) & ~1
    for (let i = 0; i < fade; i += 2) {
      const at = out.length - fade + i
      const v = ov.getInt16(at, true)
      ov.setInt16(at, Math.trunc((v * (fade - i)) / fade), true)
    }
  }
  return out
}

/** One bar of a drawn waveform. */
export interface WaveBar {
  readonly X: number
  readonly Y: number
  readonly H: number
}

/** wavePeaks draws 16-bit samples as bars, each the loudest sample of its share, scaled to the loudest. */
export const wavePeaks = (pcm: Uint8Array): Array<WaveBar> | undefined => {
  const samples = Math.trunc(pcm.length / 2)
  if (samples === 0) return undefined
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  const levels = new Array<number>(SPEECH_PEAKS).fill(0)
  let top = 1
  for (let i = 0; i < SPEECH_PEAKS; i++) {
    const end = Math.trunc(((i + 1) * samples) / SPEECH_PEAKS)
    for (let s = Math.trunc((i * samples) / SPEECH_PEAKS); s < end; s++) {
      levels[i] = Math.max(levels[i] as number, Math.abs(view.getInt16(s * 2, true)))
    }
    top = Math.max(top, levels[i] as number)
  }
  return levels.map((level, i) => {
    const h = Math.max(2, Math.trunc((level * SPEECH_BAR_MAX) / top))
    return { X: i * 3, Y: Math.trunc((SPEECH_BAR_MAX - h) / 2), H: h }
  })
}

/** durationWords says a length in words. */
export const durationWords = (ms: number): string => {
  // Go's Duration.Round(time.Second): halves away from zero.
  const seconds = Math.trunc(Math.round(Math.abs(ms) / 1000) * Math.sign(ms))
  if (seconds < 1) return "Under a second"
  if (seconds < 60) return `${seconds} s`
  return `${Math.trunc(seconds / 60)} min ${seconds % 60} s`
}

/** One script being made. */
export interface SpeechJob {
  readonly Model: string
  readonly Voice: string
  readonly VoiceName: string
  readonly Parts: ReadonlyArray<string>
  Done: number
  Cut: number
  /** active | stopping | completed | stopped | failed */
  Status: string
  Error: string
  Result: string
  Bars: Array<WaveBar> | undefined
  Length: string
  /** Stops after the part in hand. */
  readonly cancel: () => void
  readonly cancelled: Deferred.Deferred<void>
}

/** labSpeech starts a script. */
export const labSpeech = (u: UI, r: Req, w: Res) =>
  startSpeech(u, r, w, r.postFormValue("input"), r.postFormValue("model"), r.postFormValue("voice"))

export const labSpeechAgain = (u: UI, r: Req, w: Res) => {
  const note = notesOf(u).get(ownerOf(u, r), r.pathValue("id"))
  if (note === undefined || note.speech === undefined) {
    return labOutcome(u, r, w, { Error: "This script is gone. Write it again." })
  }
  return startSpeech(u, r, w, note.prompt, note.speech.Model, note.speech.Voice)
}

const startSpeech = (u: UI, r: Req, w: Res, scriptIn: string, model: string, voice: string) =>
  Effect.gen(function* () {
    const script = trimSpace(scriptIn)
    const n = [...script].length
    if (n === 0) return yield* labOutcome(u, r, w, { Error: "Write a script first." })
    if (n > SPEECH_SCRIPT_LIMIT) {
      return yield* labOutcome(u, r, w, {
        Error: `This script has ${n} characters, and the limit is ${SPEECH_SCRIPT_LIMIT}. Nothing was cut: shorten it and send it again.`
      })
    }
    if (u.d.call === undefined) return yield* labOutcome(u, r, w, { Error: statusText(503) })
    const p = u.caller(r)
    const owner = Auth.ownerId(p)
    const notes = notesOf(u)
    for (const note of notes.speechJobs(owner).values()) {
      if (note.speech?.Status === "active") {
        return yield* labOutcome(u, r, w, {
          Error: "One script at a time. Stop the one that’s running, or send this when it finishes."
        })
      }
    }
    let name = voice
    for (const v of yield* labVoices(u, model)) if (v.ID === voice) name = v.Name
    const id = "sp" + randomBytes(16).toString("hex")
    const cancelled = Deferred.makeUnsafe<void>()
    const job: SpeechJob = {
      Model: model,
      Voice: voice,
      VoiceName: name,
      Parts: splitScript(script, SPEECH_PART_LIMIT),
      Done: 0,
      Cut: 0,
      Status: "active",
      Error: "",
      Result: "",
      Bars: undefined,
      Length: "",
      cancel: () => {
        Deferred.doneUnsafe(cancelled, Effect.void)
      },
      cancelled
    }
    notes.put(owner, id, script)
    const note = notes.items.get(id) as LabNote
    note.speech = job
    yield* Effect.forkDetach(runSpeech(u, p, job))
    w.headers.set("HX-Retarget", "#lab-items")
    w.headers.set("HX-Reswap", "afterbegin")
    yield* u.fragment(r, w, "lab", "lab-item", speechItem(u, id, note))
  })

/** runSpeech makes the parts one at a time and joins what it got. */
const runSpeech = (u: UI, p: Principal, job: SpeechJob) =>
  Effect.gen(function* () {
    const call = u.d.call
    if (call === undefined) return
    const deadline = yield* Effect.forkDetach(
      Effect.andThen(Effect.sleep(Duration.millis(SPEECH_JOB_TIMEOUT)), Effect.sync(job.cancel))
    )
    const made: Array<Uint8Array> = []
    let failure = ""
    let stopped = false
    const isCancelled = Deferred.isDone(job.cancelled)
    for (const text of job.Parts) {
      if (yield* isCancelled) {
        stopped = true
        break
      }
      const body = new TextEncoder().encode(
        goJSON({ input: text, model: job.Model, response_format: "wav", voice: job.Voice })
      )
      const res = yield* Effect.raceFirst(
        Effect.map(call(p, "POST", "/v1/audio/speech", "application/json", body), (x) => x as typeof x | undefined),
        Effect.as(Deferred.await(job.cancelled), undefined)
      )
      if (res === undefined || (yield* isCancelled)) {
        stopped = true
        break
      }
      const msg = apiError(res)
      if (msg !== "") {
        failure = msg
        break
      }
      made.push(res.body)
      job.Done++
      if (res.headers?.get("X-Localbase-Audio-Truncated") === "true") job.Cut++
    }
    yield* Fiber.interrupt(deadline)
    const out = speechResult(made)
    let result = ""
    if (out.audio !== undefined && out.audio.length > 0)
      result = results(u).put(Auth.ownerId(p), "audio/wav", out.audio)
    job.Result = result
    job.Length = out.length
    job.Bars = out.bars
    if (stopped) job.Status = "stopped"
    else if (failure !== "") {
      job.Status = "failed"
      job.Error = failure
    } else if (out.error !== undefined) {
      job.Status = "failed"
      job.Error = "The parts could not be joined. Try again."
    } else job.Status = "completed"
    job.cancel()
  })

/** speechResult is the file for the parts made so far. One part stays as it came. */
export const speechResult = (
  made: ReadonlyArray<Uint8Array>
): { audio: Uint8Array | undefined; length: string; bars: Array<WaveBar> | undefined; error?: string } => {
  if (made.length === 0) return { audio: undefined, length: "", bars: undefined }
  const j = joinWAV(made)
  if ("error" in j) {
    if (made.length === 1) return { audio: made[0], length: "", bars: undefined }
    return { audio: undefined, length: "", bars: undefined, error: j.error }
  }
  const audio = made.length === 1 ? (made[0] as Uint8Array) : j.audio
  let length = ""
  const bytesPerSecond = Math.trunc((j.format.Rate * j.format.Channels * j.format.Bits) / 8)
  if (bytesPerSecond > 0) length = durationWords((j.pcm.length / bytesPerSecond) * 1000)
  const bars = j.format.Bits === 16 ? wavePeaks(j.pcm) : undefined
  return { audio, length, bars }
}

export const labSpeechStatus = (u: UI, r: Req, w: Res) => speechRender(u, r, w)

const speechRender = (u: UI, r: Req, w: Res) => {
  const id = r.pathValue("id")
  const note = notesOf(u).get(ownerOf(u, r), id)
  if (note === undefined || note.speech === undefined) {
    w.headers.set("Content-Type", "text/html; charset=utf-8")
    return Effect.void
  }
  return u.fragment(r, w, "lab", "lab-item", speechItem(u, id, note))
}

/** labSpeechStop stops after the part in hand; what was made stays. */
export const labSpeechStop = (u: UI, r: Req, w: Res) => {
  const note = notesOf(u).get(ownerOf(u, r), r.pathValue("id"))
  if (note?.speech !== undefined) {
    note.speech.cancel()
    if (note.speech.Status === "active") note.speech.Status = "stopping"
  }
  return speechRender(u, r, w)
}

export const labSpeechRemove = (u: UI, r: Req, w: Res) => {
  const owner = ownerOf(u, r)
  const note = notesOf(u).get(owner, r.pathValue("id"))
  note?.speech?.cancel()
  notesOf(u).drop(owner, r.pathValue("id"))
  w.headers.set("Content-Type", "text/html; charset=utf-8")
  return Effect.void
}

/** speechItems are the person's scripts for the tray. */
export const speechItems = (u: UI, r: Req): Array<LabItemView> => {
  const owner = ownerOf(u, r)
  const out: Array<LabItemView> = []
  for (const [id, note] of notesOf(u).speechJobs(owner)) {
    const v = speechItem(u, id, note)
    // Its file has expired: it leaves the tray.
    if (!v.Active && v.Audio === "" && v.Status === "completed") {
      notesOf(u).drop(owner, id)
      continue
    }
    out.push(v)
  }
  return out
}

/** speechItem describes a script for the tray. */
export const speechItem = (u: UI, id: string, note: LabNote): LabItemView => {
  const job = note.speech as SpeechJob
  const total = job.Parts.length
  const v = itemView({
    ID: id,
    Tool: "speech",
    Caption: note.caption,
    Prompt: note.prompt,
    At: note.at,
    Ago: agoText(note.at, Date.now()),
    Again: true,
    Status: job.Status,
    Model: job.Model,
    VoiceName: job.VoiceName,
    Part: job.Done,
    Parts: total,
    Bars: job.Bars,
    Length: job.Length,
    Active: job.Status === "active" || job.Status === "stopping"
  })
  switch (job.Status) {
    case "active":
      v.Message = total > 1 ? `Making part ${Math.min(job.Done + 1, total)} of ${total}…` : "Speaking…"
      break
    case "stopping":
      v.Message = "Stopping…"
      break
    case "stopped":
      v.Message =
        job.Done > 0
          ? `Stopped after part ${job.Done} of ${total}. Here is what was made.`
          : "Stopped. Nothing was saved."
      break
    case "failed":
      v.Message =
        job.Done > 0
          ? `This stopped at part ${job.Done + 1} of ${total}: ${job.Error} Here is what was made.`
          : job.Error
      break
    case "completed":
      if (job.Cut > 0) {
        v.Message =
          "The model cut part of this short, so some words may be missing. Listen through it, and try shorter sentences."
      }
  }
  if (job.Result !== "") v.Audio = "/app/lab/results/" + job.Result
  if (v.Audio !== "" && results(u).get(note.owner, v.Audio.slice("/app/lab/results/".length)) === undefined)
    v.Audio = ""
  v.Announce = v.Message
  if (v.Status === "completed" && v.Message === "") v.Announce = "The speech is ready."
  // Each part is news only every so often; the bar shows the rest.
  if (v.Active && v.Parts > 1) v.Announce = "Making the speech."
  return v
}

// ---- voices

/** A voice to choose: a person's own, or the model's. */
export interface LabVoice {
  readonly ID: string
  readonly Name: string
  Preview: string
  readonly Mine: boolean
  Checked: boolean
}

/** labVoices are the voices a speech model accepts: its own, then custom voices for models that clone. */
export const labVoices = (u: UI, modelID: string) =>
  Effect.gen(function* () {
    const s = u.d.catalog?.byId(modelID)
    const rt = s?.ttsRuntime
    if (rt === undefined) return [] as Array<LabVoice>
    const voice = (ID: string, Name: string, Mine = false): LabVoice => ({
      ID,
      Name,
      Mine,
      Preview: "",
      Checked: false
    })
    const out: Array<LabVoice> = []
    if (rt.kind === "llama-tts") {
      out.push(voice("default", "Default"))
      for (const v of rt.referenceVoices) out.push(voice(v.name, voiceLabel(v.name)))
      const list = u.d.voices
      if (list !== undefined) {
        const got = yield* Effect.result(list())
        if (got._tag === "Success") for (const v of got.success) out.push(voice(v.id, v.name, true))
      }
      return out
    }
    for (const v of rt.voices) out.push(voice(v.name, voiceLabel(v.name)))
    return out
  })

/** voiceChoices lists a person's own voices first and checks one: the one asked for, else the model's first. */
export const voiceChoices = (u: UI, model: string, checked: string) =>
  Effect.gen(function* () {
    const list = (yield* labVoices(u, model))
      .map((v, i) => [v, i] as const)
      .sort(([a, i], [b, j]) => (a.Mine === b.Mine ? i - j : a.Mine ? -1 : 1))
      .map(([v]) => v)
    let picked = false
    for (const v of list) {
      v.Preview = previewURL(model, v.ID)
      if (v.ID === checked) {
        v.Checked = true
        picked = true
      }
    }
    for (const v of list) {
      if (!picked && !v.Mine) {
        v.Checked = true
        picked = true
      }
    }
    if (!picked && list.length > 0) (list[0] as LabVoice).Checked = true
    return list
  })

/** voiceClones says whether a model can speak in a recorded voice. */
export const voiceClones = (u: UI, model: string): boolean => u.d.catalog?.byId(model)?.ttsRuntime?.kind === "llama-tts"

export const voiceLabel = (nameIn: string): string => {
  let name = nameIn
  const i = name.indexOf("_")
  if (i >= 0) name = name.slice(i + 1)
  if (name === "") return name
  return name.slice(0, 1).toUpperCase() + name.slice(1)
}

/** labVoicePreview speaks a short sentence in a voice, once per model and voice. */
export const labVoicePreview = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    // A preview can load a model, which can move another out of memory, so a page elsewhere can't
    // ask for one, not even under the same domain.
    const site = r.header("Sec-Fetch-Site")
    if (site !== "" && site !== "same-origin" && site !== "none") {
      httpError(w, "Forbidden", 403)
      return
    }
    const model = r.queryGet("model")
    const voice = r.queryGet("voice")
    const key = model + "\x00" + voice
    const previews = u.keep("lab.previews", () => ({ items: new Map<string, Uint8Array>() }))
    let audio = previews.items.get(key)
    if (audio === undefined) {
      const body = new TextEncoder().encode(goJSON({ input: PREVIEW_SENTENCE, model, response_format: "wav", voice }))
      const res = yield* u.call(r, "POST", "/v1/audio/speech", "application/json", body)
      const msg = apiError(res)
      if (msg !== "") {
        httpError(w, msg, 502)
        return
      }
      audio = res.body
      if (previews.items.size >= PREVIEW_CACHE_SIZE) previews.items = new Map()
      previews.items.set(key, audio)
    }
    w.headers.set("Content-Type", "audio/wav")
    w.headers.set("Cache-Control", "private, no-store")
    serveContent(r, w, audio)
  })

/** previewURL plays a sample of a voice. */
export const previewURL = (model: string, voice: string): string =>
  "/app/lab/voices/preview?model=" + queryEscape(model) + "&voice=" + queryEscape(voice)
