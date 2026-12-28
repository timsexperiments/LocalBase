// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Reading what whisper-server heard: markers for "no speech", and context that misled it. */
import { isObject } from "../../shared/guards.ts"
import type { Obj } from "./validate.ts"

export type TranscriptFormat = "json" | "text" | "srt" | "verbose_json" | "vtt"

/** Nobody can say the underscore, so this one goes wherever it is. */
const BLANK_AUDIO = /\[\s*BLANK_AUDIO\s*\]/g
/** The others count only as a whole line, which is a whole segment. */
const NO_SPEECH_LINE = /^\s*\[\s*(?:blank[ _]audio|silence|no[ _](?:speech|audio)|music(?: playing)?|noise)\s*\]\s*$/i

/** Dots or music notes alone, which larger models write for a hum or a beep. */
const NO_WORDS_LINE = /^\s*[.…♪♫][\s.…♪♫]*$/

const withoutMarkers = (text: string): string =>
  text
    .replace(BLANK_AUDIO, "")
    .split("\n")
    .filter((line) => !NO_SPEECH_LINE.test(line) && !NO_WORDS_LINE.test(line))
    .join("\n")

const CUE = /^(?:\d+\n)?(\d+:\d\d:\d\d[.,]\d{3} --> [^\n]*)\n?([^]*)$/

/** Subtitles without the cues that hold only a marker. */
const withoutMarkerCues = (subtitles: string, format: "srt" | "vtt"): string => {
  const cues = subtitles.split(/\n{2,}/).flatMap((block) => {
    const cue = CUE.exec(block)
    if (cue === null) return []
    const text = withoutMarkers(cue[2]!)
    return text.trim() === "" ? [] : [`${cue[1]}\n${text}`]
  })
  return format === "vtt"
    ? "WEBVTT\n\n" + cues.map((c) => `${c}\n\n`).join("")
    : cues.map((c, i) => `${i + 1}\n${c}\n\n`).join("")
}

/** A plain or subtitle answer without its markers. */
export const cleanText = (raw: string, format: "text" | "srt" | "vtt"): string => {
  if (format === "text") return withoutMarkers(raw)
  const hasMarker = raw.split("\n").some((line) => withoutMarkers(line) !== line)
  return hasMarker || raw.trim() === "" ? withoutMarkerCues(raw, format) : raw
}

/** A checked JSON answer without its markers. */
export const cleanJSON = (d: Obj): Obj => {
  const out: Obj = { ...d, text: withoutMarkers(d["text"] as string) }
  if (Array.isArray(d["segments"])) {
    out["segments"] = d["segments"]
      .filter(isObject)
      .map((s) => ({ ...s, text: withoutMarkers(s["text"] as string) }))
      .filter((s) => s.text.trim() !== "")
      .map((s, id) => ({ ...s, id }))
  }
  return out
}

/** The words alone of a cleaned answer. */
export const wordsOf = (answer: string, format: "text" | "srt" | "vtt"): string =>
  format === "text"
    ? answer
    : answer
        .split(/\n{2,}/)
        .map((block) => CUE.exec(block)?.[2] ?? "")
        .join(" ")

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
const phrase = (list: ReadonlyArray<string>) => ` ${list.join(" ")} `

/** So few words in a row can be what was said, so they don't count as the context repeated. */
const SAID_IN_FULL = 4
const RUN = 8

/** Whether a transcript repeats its context, which Whisper does when it hears no words. */
const echoes = (context: string, transcript: string): boolean => {
  const given = words(context)
  const heard = words(transcript)
  const repeated = phrase([...given, ...given])
  if (given.length >= SAID_IN_FULL && phrase(heard).includes(phrase(given))) return true
  if (heard.length >= SAID_IN_FULL && repeated.includes(phrase(heard))) return true
  return heard.some((_, i) => i + RUN <= heard.length && repeated.includes(phrase(heard.slice(i, i + RUN))))
}

/** Chinese and Japanese share characters, so they count as one. */
const SCRIPTS = [
  /\p{Script=Latin}/gu,
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu,
  ...["Hangul", "Cyrillic", "Greek", "Arabic", "Hebrew", "Devanagari", "Thai"].map(
    (name) => new RegExp(`\\p{Script=${name}}`, "gu")
  )
]
const count = (text: string, script: RegExp) => text.match(script)?.length ?? 0

/** Whether the transcript is mostly in a script the context has none of. */
const inAnotherScript = (context: string, transcript: string): boolean => {
  const main = SCRIPTS.map((script) => ({ script, letters: count(transcript, script) })).reduce((a, b) =>
    b.letters > a.letters ? b : a
  )
  return main.letters > 0 && count(context, main.script) === 0
}

/**
 * Whether the context may have spoiled a transcript, which is then made again without it. Context in
 * another language makes Whisper drop or replace whole sentences.
 */
export const misled = (context: string, transcript: string): boolean =>
  echoes(context, transcript) || inAnotherScript(context, transcript)
