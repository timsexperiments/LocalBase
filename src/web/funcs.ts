// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The figures and words the pages print, the memory gauge's layout, and which download to suggest. */
import { createHash } from "node:crypto"
import { hostname } from "node:os"
import type { Principal } from "../auth/auth.ts"
import { compare } from "../collate/collate.ts"

export const GIB = 2 ** 30

/** How many equal segments the memory gauge has. */
export const GAUGE_SEGMENT_COUNT = 48
const GAUGE_HEIGHT = 20
/** The least that prints as a figure: less prints "<0.1 GiB". */
const GIB_FLOOR = Math.floor(GIB / 20) + 1

export const gibText = (b: number): string => (b > 0 && b < GIB_FLOOR ? "<0.1 GiB" : `${(b / GIB).toFixed(1)} GiB`)

export interface GaugeSegment {
  readonly X: number
  readonly Y: number
  readonly W: number
  readonly H: number
  /** other | models | sliver | free | unknown */
  readonly Kind: string
}

const seg = (X: number, Y: number, W: number, H: number, Kind: string): GaugeSegment => ({ X, Y, W, H, Kind })

/** Other apps, then models, then free; a dashed rule without a reading. */
export const gaugeSegments = (other: number, models: number, capacity: number): Array<GaugeSegment> => {
  if (other < 0 || capacity <= 0) {
    return Array.from({ length: GAUGE_SEGMENT_COUNT }, (_, i) => seg(i * 10, GAUGE_HEIGHT / 2 - 1, 6, 2, "unknown"))
  }
  const count = (n: number): number =>
    n < GIB_FLOOR ? 0 : Math.max(1, Math.round((n * GAUGE_SEGMENT_COUNT) / capacity))
  let o = count(other)
  let m = count(models)
  const sliver = models > 0 && models * GAUGE_SEGMENT_COUNT < capacity / 2
  if (sliver) m = 1
  while (o + m > GAUGE_SEGMENT_COUNT || (o + m === GAUGE_SEGMENT_COUNT && other + models < capacity)) {
    if (o >= m) o--
    else m--
  }
  return Array.from({ length: GAUGE_SEGMENT_COUNT }, (_, i) => {
    const x = i * 10
    if (i < o) return seg(x, GAUGE_HEIGHT - 11, 8, 11, "other")
    if (i < o + m && sliver) return seg(x + 3, 0, 2, GAUGE_HEIGHT, "sliver")
    if (i < o + m) return seg(x, 0, 8, GAUGE_HEIGHT, "models")
    if (i % 4 === 0) return seg(x + 3, 0, 2, GAUGE_HEIGHT, "free")
    return seg(x + 3, 6, 2, GAUGE_HEIGHT - 6, "free")
  })
}

/** The hostname without ".local". */
export const computerName = (): string => {
  const host = hostname().replace(/\.local$/, "")
  return host === "" ? "This computer" : host
}

/** What this computer is doing, in words, and the strip's state. */
export const stripWord = (
  state: string,
  pressure: string,
  settling: boolean,
  busy: boolean
): readonly [word: string, state: string] => {
  if (state === "starting") return ["Getting the model ready", "load"]
  if (state === "draining") return ["Finishing", "load"]
  if (settling) return ["Memory just freed, ready in a few seconds", "settling"]
  if (pressure === "critical") return ["Not enough memory", "short"]
  if (busy) return ["Busy", "load"]
  if (pressure === "constrained") return ["Memory is tight", "short"]
  return ["Ready", "ready"]
}

/** What the memory list shows, always adding up to total. */
export const memoryRows = (
  total: number,
  available: number,
  models: number
): readonly [shownModels: number, other: number, free: number] => {
  const shownModels = Math.min(Math.max(models, 0), total)
  const free = Math.min(Math.max(available, 0), total - shownModels)
  return [shownModels, total - shownModels - free, free]
}

/** The way forward when memory is short, in full and for a phone. */
export const stripAdvice = (
  pressure: string,
  settling: boolean,
  reducedLoad: boolean
): readonly [full: string, short: string] => {
  if (settling) return ["", ""]
  const mayNotStart = "A reply may not start."
  switch (pressure) {
    case "critical":
      return ["Free a loaded model or close other apps. You can still send, but a reply may not start.", mayNotStart]
    case "constrained":
      return ["If a reply won’t start, free a loaded model or close other apps. You can still send.", mayNotStart]
  }
  if (!reducedLoad) return ["", ""]
  return [
    "Little memory was free, so the model may be slower or remember less of a long chat. Close other apps to give it more room.",
    "Low memory: replies may be slower."
  ]
}

/** How LocalBase's share was arrived at. */
export const SOURCE_WORDS: Readonly<Record<string, string>> = {
  measured: "Measured",
  planned: "Estimated",
  mixed: "Includes estimates"
}

/** How one model's figure was arrived at, for a sentence. */
export const ROW_SOURCE: Readonly<Record<string, string>> = { measured: "measured", planned: "estimated" }

export const RUNTIME_TASKS: Readonly<Record<string, string>> = {
  llm: "Chat",
  stt: "Transcription",
  tts: "Speech",
  image: "Images",
  video: "Video"
}

/** Names a person's chats in their browser's storage without saying who they are. */
export const personKey = (p: Principal): string =>
  createHash("sha256")
    .update(p.kind + "\x00" + p.id)
    .digest("hex")
    .slice(0, 16)

/** The top-level destination a page belongs to. */
export const section = (page: string): string => {
  switch (page) {
    case "chat":
    case "running":
      return page
    case "studio":
    case "lab":
      return "studio"
    case "library":
    case "get":
    case "details":
    case "import":
    case "backends":
      return "models"
    case "notfound":
    case "forbidden":
      return ""
  }
  return "more"
}

/** A name's first letter, upper-cased ("A" if none). */
export const initial = (name: string): string => [...name.trim()][0]?.toUpperCase() ?? "A"

export const words = (text: string): Array<string> => text.split(/\s+/).filter((w) => w !== "")

/** Names something by how it begins. */
export const firstWords = (text: string): string => {
  const all = words(text)
  const trim = (s: string) => s.replace(/[ .,;:!?]+$/, "")
  if (all.length <= 6) return trim(all.join(" "))
  return trim(all.slice(0, 6).join(" ")) + "…"
}

const FILE_NAME_LENGTH = 60

/**
 * A file's name from what it holds, in any script: without characters a system refuses or hides, and
 * short enough to read. `n` tells a batch's files apart.
 */
export const fileName = (text: string, fallback: string, ext: string, n?: number): string => {
  const tidy = (s: string) => s.replace(/^[\s.,;:-]+|[\s.,;:-]+$/g, "")
  const chars = [...tidy(words(text.normalize("NFC").replace(/[\p{C}<>:"/\\|?*…]/gu, " ")).join(" "))]
  let name = chars.join("")
  if (chars.length > FILE_NAME_LENGTH) {
    const cut = chars.slice(0, FILE_NAME_LENGTH).join("")
    const space = cut.lastIndexOf(" ")
    name = tidy(space > cut.length / 2 ? cut.slice(0, space) : cut)
  }
  // Windows keeps these names for itself.
  if (name === "" || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name)) name = fallback
  return name + (n === undefined ? "" : ` ${n}`) + "." + ext
}

/** A download's header for a name from fileName: for old clients in plain letters, then as it is. */
export const attachment = (name: string): string => {
  const plain = name.replace(/[^\x20-\x7e]/g, "_").replace(/["%\\]/g, "_")
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())
  return `attachment; filename="${plain}"; filename*=UTF-8''${encoded}`
}

/** A figure for a sentence. */
export const aboutGib = (b: number): string => (b < GIB_FLOOR ? "less than 0.1 GiB" : "about " + gibText(b))

export const usesText = (b: number): string => "Uses " + aboutGib(b) + " while running."

export const sizeText = (b: number): string => (b < 1e9 ? `${(b / 1e6).toFixed(0)} MB` : `${(b / 1e9).toFixed(1)} GB`)

export const gb = (b: number): string => `${(b / 1e9).toFixed(1)} GB`

/** Why a rough figure gives pause; a negative free is an unknown one. */
export const mayNotFitText = (needs: number, free: number): string => {
  let text = "May not fit"
  if (needs > 0) {
    text += ": " + aboutGib(needs) + " needed"
    if (free >= 0) text += ", this computer has " + gibText(free) + " free"
  }
  return text
}

/** The figures of {@link mayNotFitText} alone. */
export const mayNotFitDetail = (text: string): string =>
  text.startsWith("May not fit: a") ? "A" + text.slice("May not fit: a".length) + "." : ""

/** Groups a whole number's digits with commas. */
export const num = (n: number): string => Math.trunc(n).toLocaleString("en-US")

/** Part of a whole as a percentage with one decimal. */
export const pct = (part: number, whole: number): string =>
  whole <= 0 ? "0" : ((100 * Math.max(part, 0)) / whole).toFixed(1)

// ---- which download to suggest

export interface DownloadChoice {
  readonly path: string
  readonly sizeBytes: number
  readonly quant: string | undefined
  /** fits | tight | wont-fit | "" (unknown) */
  readonly verdict: string
}

const LOW_QUALITY_RE = /(?:^|[-_])(?:IQ[12]|Q[12]|TQ[12])(?:_|$)/i
const AUXILIARY_RE = /(?:^|\/)(?:mtp[-_./]|mmproj[-_.]|projectors?\/)/i
const BALANCED_RE = /^Q[4568]/

/** Very low-bit quantizations (1–2 bit). */
export const lowQualityQuant = (quant: string | undefined): boolean => quant !== undefined && LOW_QUALITY_RE.test(quant)

/** Balanced Q4 with known headroom, never low-bit; -1 when none qualifies. */
export const recommendedChoice = (choices: ReadonlyArray<DownloadChoice>): number => {
  const rank = (c: DownloadChoice): number => {
    const quant = c.quant === undefined ? "" : c.quant.toUpperCase().replace(/^UD-/, "")
    const quality = quant === "Q4_K_M" ? 0 : quant === "Q4_K_XL" ? 1 : BALANCED_RE.test(quant) ? 2 : 3
    const fit = c.verdict === "fits" ? 0 : c.verdict === "tight" ? 1 : 2
    return fit * 10 + quality
  }
  let best = -1
  choices.forEach((c, i) => {
    if (c.quant === undefined || lowQualityQuant(c.quant) || AUXILIARY_RE.test(c.path)) return
    if (best === -1 || rank(c) < rank(choices[best] as DownloadChoice)) best = i
  })
  return best
}

/** Indexes of the choices: the recommendation first, then by size, then by path. */
export const orderedChoices = (choices: ReadonlyArray<DownloadChoice>): Array<number> => {
  const rec = recommendedChoice(choices)
  return choices
    .map((_, i) => i)
    .sort((ia, ib) => {
      const x = choices[ia] as DownloadChoice
      const y = choices[ib] as DownloadChoice
      if ((ia === rec) !== (ib === rec)) return ia === rec ? -1 : 1
      return x.sizeBytes - y.sizeBytes || compare(x.path, y.path)
    })
}

export interface CatalogIdentity {
  readonly ID: string
  readonly Name: string
  readonly DisplayName: string
  readonly Source: string
  readonly QualificationState: string
  readonly Trust: string
}

/** A name without its quantization, "-gguf" or punctuation. */
const modelIdentity = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[-_](?:ud[-_])?(?:i?q\d.*|bf16|f16)$/i, "")
    .replace(/[-_]gguf$/i, "")
    .replace(/[^a-z0-9]/g, "")

/** The qualified catalog model for a Hub repository, or -1. */
export const qualifiedCatalogMatch = (repo: string, models: ReadonlyArray<CatalogIdentity>): number => {
  const name = repo.slice(repo.lastIndexOf("/") + 1)
  return models.findIndex((m) => {
    if (m.QualificationState !== "qualified" || (m.Trust !== "" && m.Trust !== "qualified")) return false
    const label = m.DisplayName === "" ? m.Name : m.DisplayName
    return (
      m.Source.replace(/\/$/, "") === "https://huggingface.co/" + repo || modelIdentity(label) === modelIdentity(name)
    )
  })
}
