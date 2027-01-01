// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Transcribe studio: a recording or a file becomes a detached
 * run, and the transcript comes back with the times of each stretch, which seek the audio and make
 * the subtitle exports.
 */
import { Effect } from "effect"
import type { UI } from "./core.ts"
import { attachment, fileName, firstWords, words } from "./funcs.ts"
import { type Req, type Res, notFound } from "./http.ts"
import { labModels, labOutcome, modelCan, ownerOf } from "./lab.ts"
import { findRun, labItem, notesOf } from "./labruns.ts"
import { installedOnly } from "./studio.ts"

/** One stretch of a transcript, with its times as people read and hear them. */
export interface LabSegment {
  readonly Start: number
  readonly End: number
  readonly Text: string
  /** Where it starts, as a person reads it: 1:05. */
  readonly Stamp: () => string
  /** The same for someone listening: "1 minute 5 seconds". */
  readonly Spoken: () => string
}

export const segment = (start: number, end: number, text: string): LabSegment => ({
  Start: start,
  End: end,
  Text: text,
  Stamp: () => stamp(start),
  Spoken: () => spoken(start)
})

const two = (n: number): string => String(n).padStart(2, "0")

export const stamp = (start: number): string => {
  const total = Math.trunc(start)
  const minutes = Math.trunc(total / 60)
  if (total < 3600) return `${minutes}:${two(total % 60)}`
  return `${Math.trunc(total / 3600)}:${two(minutes % 60)}:${two(total % 60)}`
}

export const spoken = (start: number): string => {
  const total = Math.trunc(start)
  const unit = (n: number, name: string) => (n === 1 ? "1 " + name : `${n} ${name}s`)
  if (total < 60) return unit(total, "second")
  return unit(Math.trunc(total / 60), "minute") + " " + unit(total % 60, "second")
}

/** What a transcript was asked for, to try again. */
export interface TranscriptRequest {
  readonly File: string
  readonly Model: string
  /** "" to detect it. */
  readonly Language: string
  readonly Translate: boolean
  /** Names and terms to expect. */
  readonly Words: string
}

/** Cantonese, which only the third large Whisper knows. */
export const CANTONESE = "yue"

/** Every language Whisper takes; Detect leaves it to the model. The ones most asked for come first. */
export const TRANSCRIPT_LANGUAGES: ReadonlyArray<{ readonly Code: string; readonly Name: string }> = [
  ["en", "English"],
  ["es", "Spanish"],
  ["fr", "French"],
  ["de", "German"],
  ["it", "Italian"],
  ["pt", "Portuguese"],
  ["nl", "Dutch"],
  ["ru", "Russian"],
  ["zh", "Chinese"],
  ["ja", "Japanese"],
  ["ko", "Korean"],
  ["ar", "Arabic"],
  ["hi", "Hindi"],
  ["af", "Afrikaans"],
  ["sq", "Albanian"],
  ["am", "Amharic"],
  ["hy", "Armenian"],
  ["as", "Assamese"],
  ["az", "Azerbaijani"],
  ["ba", "Bashkir"],
  ["eu", "Basque"],
  ["be", "Belarusian"],
  ["bn", "Bengali"],
  ["bs", "Bosnian"],
  ["br", "Breton"],
  ["bg", "Bulgarian"],
  ["my", "Burmese"],
  [CANTONESE, "Cantonese"],
  ["ca", "Catalan"],
  ["hr", "Croatian"],
  ["cs", "Czech"],
  ["da", "Danish"],
  ["et", "Estonian"],
  ["fo", "Faroese"],
  ["fi", "Finnish"],
  ["gl", "Galician"],
  ["ka", "Georgian"],
  ["el", "Greek"],
  ["gu", "Gujarati"],
  ["ht", "Haitian Creole"],
  ["ha", "Hausa"],
  ["haw", "Hawaiian"],
  ["he", "Hebrew"],
  ["hu", "Hungarian"],
  ["is", "Icelandic"],
  ["id", "Indonesian"],
  ["jw", "Javanese"],
  ["kn", "Kannada"],
  ["kk", "Kazakh"],
  ["km", "Khmer"],
  ["lo", "Lao"],
  ["la", "Latin"],
  ["lv", "Latvian"],
  ["ln", "Lingala"],
  ["lt", "Lithuanian"],
  ["lb", "Luxembourgish"],
  ["mk", "Macedonian"],
  ["mg", "Malagasy"],
  ["ms", "Malay"],
  ["ml", "Malayalam"],
  ["mt", "Maltese"],
  ["mi", "Maori"],
  ["mr", "Marathi"],
  ["mn", "Mongolian"],
  ["ne", "Nepali"],
  ["no", "Norwegian"],
  ["nn", "Norwegian Nynorsk"],
  ["oc", "Occitan"],
  ["ps", "Pashto"],
  ["fa", "Persian"],
  ["pl", "Polish"],
  ["pa", "Punjabi"],
  ["ro", "Romanian"],
  ["sa", "Sanskrit"],
  ["sr", "Serbian"],
  ["sn", "Shona"],
  ["sd", "Sindhi"],
  ["si", "Sinhala"],
  ["sk", "Slovak"],
  ["sl", "Slovenian"],
  ["so", "Somali"],
  ["su", "Sundanese"],
  ["sw", "Swahili"],
  ["sv", "Swedish"],
  ["tl", "Tagalog"],
  ["tg", "Tajik"],
  ["ta", "Tamil"],
  ["tt", "Tatar"],
  ["te", "Telugu"],
  ["th", "Thai"],
  ["bo", "Tibetan"],
  ["tr", "Turkish"],
  ["tk", "Turkmen"],
  ["uk", "Ukrainian"],
  ["ur", "Urdu"],
  ["uz", "Uzbek"],
  ["vi", "Vietnamese"],
  ["cy", "Welsh"],
  ["yi", "Yiddish"],
  ["yo", "Yoruba"]
].map(([Code, Name]) => ({ Code: Code as string, Name: Name as string }))

/** What Whisper calls a language where that isn't its name here. */
const WHISPER_NAMES: Readonly<Record<string, string>> = { myanmar: "my", nynorsk: "nn" }

export const languageName = (codeIn: string): string => {
  const typed = codeIn.trim()
  const code = WHISPER_NAMES[typed.toLowerCase()] ?? typed
  for (const l of TRANSCRIPT_LANGUAGES) {
    if (l.Code.toLowerCase() === code.toLowerCase() || l.Name.toLowerCase() === code.toLowerCase()) return l.Name
  }
  if (code === "") return ""
  return code.slice(0, 1).toUpperCase() + code.slice(1)
}

const ENGLISH_ONLY_RE = /(^|[-_.])en($|[-_.])/i

/**
 * Says a transcription model hears English only. The catalog marks the models that take other languages;
 * anything else goes by the model's name, as the Hub listing does.
 */
const englishOnly = (u: UI, id: string): boolean => {
  const s = u.d.catalog?.byId(id)
  if (s !== undefined && s.capabilities.some((c) => c.id === "multilingual")) return false
  return ENGLISH_ONLY_RE.test(id)
}

export const knowsCantonese = (model: string): boolean => /large-v3/i.test(model)

export const sttModels = Effect.fnUntraced(function* (u: UI) {
  const models = installedOnly(u, labModels(u, "stt"))
  for (const m of models) {
    m.EnglishOnly = englishOnly(u, m.ID)
    m.Translates = !m.EnglishOnly && (yield* modelCan(u, m.ID, "translation"))
    m.Cantonese = knowsCantonese(m.ID)
  }
  return models
})

/** The tray's name for a transcript: a file's name, or that it was recorded. */
export const transcriptCaption = (file: string): string =>
  file === "" || file.startsWith("recording") ? "Recording" : file

export const noSpeech = (caption: string): string =>
  "No speech was heard" + (caption === "Recording" ? ". Check your microphone." : " in this file.")

/** The words with each changed line put in its old place, so what stands between the lines stays. */
export const correctedText = (text: string, before: ReadonlyArray<string>, after: ReadonlyArray<string>): string => {
  let out = ""
  let at = 0
  for (const [i, line] of before.entries()) {
    const found = text.indexOf(line, at)
    if (found < 0) return after.filter((s) => s !== "").join(" ")
    out += text.slice(at, found) + (after[i] ?? "")
    at = found + line.length
  }
  return (out + text.slice(at)).replace(/ {2,}/g, " ").trim()
}

/** A transcript's lines as text fields. */
export const labTranscriptEdit = (u: UI, r: Req, w: Res) => transcriptFields(u, r, w)

const transcriptFields = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const run = yield* findRun(u, r, r.pathValue("id"))
  if (run === "later") return yield* transcriptError(u, r, w, LATER)
  if (run === "gone") return yield* transcriptGone(u, r, w)
  const v = yield* labItem(u, r, run)
  if ((v.Segments?.length ?? 0) > TRANSCRIPT_LINES) {
    const most = TRANSCRIPT_LINES.toLocaleString("en-US")
    return yield* transcriptError(u, r, w, `This transcript has more than ${most} lines, too many to correct here.`)
  }
  v.Editing = v.Transcript !== ""
  yield* u.fragment(w, "lab", "lab-item", v)
})

/** Says it above the transcripts and leaves the fields, so what was typed can still be copied. */
const transcriptError = (u: UI, r: Req, w: Res, message: string) => {
  w.headers.set("HX-Retarget", "#lab-result")
  return labOutcome(u, r, w, { Error: message })
}

const LATER = "This transcript couldn’t be loaded. Try again."

const transcriptGone = (u: UI, r: Req, w: Res) =>
  transcriptError(u, r, w, "This transcript is no longer here. Transcripts stay for 30 minutes.")

/** The longest recording that fits is under 15 minutes: room for eleven lines a second. */
export const TRANSCRIPT_LINES = 10_000
/** Room for as many lines, with what the form writes around each, and the words in any script. */
export const TRANSCRIPT_FORM_LIMIT = 4 << 20

/** Saves corrected lines: every later copy and export has them. A line left empty goes. */
export const labTranscriptSave = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const id = r.pathValue("id")
  const form = yield* r.multipartForm(TRANSCRIPT_LINES)
  if (form === undefined) {
    return yield* transcriptError(u, r, w, "These corrections are too long or could not be read, so nothing was saved.")
  }
  const lines = (form.get("line") ?? []).map((p) => (p.isFile ? "" : p.value))
  const run = yield* findRun(u, r, id)
  if (run === "later") return yield* transcriptError(u, r, w, LATER)
  const d = notesOf(u).get(ownerOf(u, r), id)?.data
  if (run === "gone" || d === undefined || d.text === "") return yield* transcriptGone(u, r, w)
  if (lines.length !== Math.max(d.segments.length, 1)) {
    return yield* transcriptError(u, r, w, "This transcript was changed in another tab, so nothing was saved here.")
  }
  if (lines.every((line) => line.trim() === "")) {
    return yield* transcriptError(u, r, w, "Leave at least one line, or remove the transcript.")
  }
  if (d.segments.length === 0) d.text = (lines[0] ?? "").replace(/\r\n?/g, "\n").trim()
  else {
    const after = lines.map((line) => words(line).join(" "))
    const before = d.segments
    d.text = correctedText(
      d.text,
      before.map((s) => s.Text),
      after
    )
    d.segments = before.flatMap((s, i) => (after[i] ? [segment(s.Start, s.End, after[i])] : []))
  }
  yield* u.fragment(w, "lab", "lab-item", yield* labItem(u, r, run))
})

/** Formats seconds for SRT (a comma) or VTT (a dot). */
const subtitleTime = (seconds: number, mark: string): string => {
  const ms = Math.round(Math.max(seconds, 0) * 1000)
  const clock = [ms / 3600000, (ms / 60000) % 60, (ms / 1000) % 60].map((n) => two(Math.trunc(n))).join(":")
  return clock + mark + String(ms % 1000).padStart(3, "0")
}

export const transcriptSRT = (segments: ReadonlyArray<LabSegment>): string =>
  segments
    .map((s, i) => `${i + 1}\n${subtitleTime(s.Start, ",")} --> ${subtitleTime(s.End, ",")}\n${s.Text}\n\n`)
    .join("")

/** VTT marks its words up, so these characters are written another way. */
const cueText = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

export const transcriptVTT = (segments: ReadonlyArray<LabSegment>): string =>
  "WEBVTT\n\n" +
  segments.map((s) => `${subtitleTime(s.Start, ".")} --> ${subtitleTime(s.End, ".")}\n${cueText(s.Text)}\n\n`).join("")

/** Downloads a transcript as text or subtitles. */
export const labTranscriptExport = (u: UI, r: Req, w: Res) => {
  const note = notesOf(u).get(ownerOf(u, r), r.pathValue("id"))
  if (note === undefined || note.data.text === "") {
    notFound(w)
    return Effect.void
  }
  const segments = note.data.segments
  const format = r.queryGet("format")
  let body: string
  let ext: string
  if (format === "srt" && segments.length > 0) [body, ext] = [transcriptSRT(segments), "srt"]
  else if (format === "vtt" && segments.length > 0) [body, ext] = [transcriptVTT(segments), "vtt"]
  else if (format === "txt") [body, ext] = [note.data.text + "\n", "txt"]
  else {
    notFound(w)
    return Effect.void
  }
  w.headers.set("Content-Type", "text/plain; charset=utf-8")
  // After the file it came from; a recording has no name, so after its first words.
  const file = note.data.transcript?.File ?? note.caption
  const recorded = transcriptCaption(file) !== file
  const title = recorded ? firstWords(note.data.text) : file.replace(/\.[^.]*$/, "")
  w.headers.set("Content-Disposition", attachment(fileName(title, "transcript", ext)))
  w.headers.set("Cache-Control", "private, no-store")
  w.write(body)
  return Effect.void
}
