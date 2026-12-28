// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Transcribe studio: a recording or a file becomes a detached
 * run, and the transcript comes back with the times of each stretch, which seek the audio and make
 * the subtitle exports.
 */
import { Effect } from "effect"
import type { UI } from "./core.ts"
import { type Req, type Res, notFound } from "./http.ts"
import { labModels, modelCan, ownerOf } from "./lab.ts"
import { notesOf } from "./labruns.ts"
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
}

/** Offered by name; Detect leaves it to the model. */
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
  ["hi", "Hindi"]
].map(([Code, Name]) => ({ Code: Code as string, Name: Name as string }))

export const languageName = (codeIn: string): string => {
  const code = codeIn.trim()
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

export const sttModels = Effect.fnUntraced(function* (u: UI) {
  const models = installedOnly(u, labModels(u, "stt"))
  for (const m of models) {
    m.EnglishOnly = englishOnly(u, m.ID)
    m.Translates = !m.EnglishOnly && (yield* modelCan(u, m.ID, "translation"))
  }
  return models
})

/** The tray's name for a transcript: a file's name, or that it was recorded. */
export const transcriptCaption = (file: string): string =>
  file === "" || file.startsWith("recording") ? "Recording" : file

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

export const transcriptVTT = (segments: ReadonlyArray<LabSegment>): string =>
  "WEBVTT\n\n" +
  segments.map((s) => `${subtitleTime(s.Start, ".")} --> ${subtitleTime(s.End, ".")}\n${s.Text}\n\n`).join("")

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
  w.headers.set("Content-Disposition", `attachment; filename="transcript.${ext}"`)
  w.headers.set("Cache-Control", "private, no-store")
  w.write(body)
  return Effect.void
}
