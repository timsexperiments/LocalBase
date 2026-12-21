// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Transcribe studio (labtranscript.go, DESIGN §22.20): a recording or a file becomes a detached
 * run, and the transcript comes back with the times of each stretch, which seek the audio and make
 * the subtitle exports.
 */
import { Effect } from "effect"
import type { UI } from "./core.ts"
import { type Req, type Res, notFound } from "./http.ts"
import { type LabModel, labModels, ownerOf } from "./lab.ts"
import { notesOf } from "./labruns.ts"
import { sprintf } from "./template/values.ts"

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

/** Go's int(float64): toward zero. */
const goInt = (f: number): number => Math.trunc(f)

export const stamp = (start: number): string => {
  const total = goInt(start)
  if (total >= 3600) return sprintf("%d:%02d:%02d", [Math.trunc(total / 3600), Math.trunc(total / 60) % 60, total % 60])
  return sprintf("%d:%02d", [Math.trunc(total / 60), total % 60])
}

export const spoken = (start: number): string => {
  const total = goInt(start)
  const unit = (n: number, name: string) => (n === 1 ? "1 " + name : `${n} ${name}s`)
  if (total < 60) return unit(total, "second")
  return unit(Math.trunc(total / 60), "minute") + " " + unit(total % 60, "second")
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

/** languageName names a language the model reports, by code or by its own name. */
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
 * englishOnly says a transcription model hears English only. The catalog marks the models that take
 * other languages; anything else goes by the model's name, as the Hub listing does.
 */
export const englishOnly = (u: UI, id: string): boolean => {
  const s = u.d.catalog?.byId(id)
  if (s !== undefined && s.capabilities.some((c) => c.id === "multilingual")) return false
  return ENGLISH_ONLY_RE.test(id)
}

/** sttModels are the selected transcription models, each saying if it hears English only. */
export const sttModels = (u: UI): Array<LabModel> => {
  const models = labModels(u, "stt")
  for (const m of models) m.EnglishOnly = englishOnly(u, m.ID)
  return models
}

/** transcriptCaption is the tray's name for it: a file's name, or that it was recorded. */
export const transcriptCaption = (file: string): string =>
  file === "" || file.startsWith("recording") ? "Recording" : file

/** subtitleTime formats seconds for SRT (a comma) or VTT (a dot). */
export const subtitleTime = (seconds: number, mark: string): string => {
  // Go's math.Round rounds halves away from zero, as Math.round does for a number that isn't negative.
  const ms = Math.round(Math.max(seconds, 0) * 1000)
  return sprintf("%02d:%02d:%02d%s%03d", [
    Math.trunc(ms / 3600000),
    Math.trunc(ms / 60000) % 60,
    Math.trunc(ms / 1000) % 60,
    mark,
    ms % 1000
  ])
}

/** transcriptSRT writes numbered subtitles. */
export const transcriptSRT = (segments: ReadonlyArray<LabSegment>): string =>
  segments
    .map((s, i) => `${i + 1}\n${subtitleTime(s.Start, ",")} --> ${subtitleTime(s.End, ",")}\n${s.Text}\n\n`)
    .join("")

/** transcriptVTT writes web subtitles. */
export const transcriptVTT = (segments: ReadonlyArray<LabSegment>): string =>
  "WEBVTT\n\n" +
  segments.map((s) => `${subtitleTime(s.Start, ".")} --> ${subtitleTime(s.End, ".")}\n${s.Text}\n\n`).join("")

/** labTranscriptExport downloads a transcript as text or subtitles. */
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
