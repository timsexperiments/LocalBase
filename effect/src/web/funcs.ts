// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The UI's pure helpers: the figures and words pages print (gauge.go, welcome.go, models.go,
 * web.go), the memory gauge's layout, and the discovery page's download choice (choice.go).
 */
import { createHash } from "node:crypto"
import { hostname } from "node:os"
import type { Principal } from "../auth/auth.ts"
import { sprintf, toFixed } from "./template/values.ts"

export const GIB = 2 ** 30

/** How many equal segments the memory gauge has. */
export const GAUGE_SEGMENT_COUNT = 48
const GAUGE_HEIGHT = 20
/** The least that prints as a figure: less prints "<0.1 GiB". */
export const GIB_FLOOR = Math.floor(GIB / 20) + 1

/** gibText: bytes for people. */
export const gibText = (b: number): string => (b > 0 && b < GIB_FLOOR ? "<0.1 GiB" : `${toFixed(b / GIB, 1)} GiB`)

/** One piece of the memory gauge. */
export interface GaugeSegment {
  readonly X: number
  readonly Y: number
  readonly W: number
  readonly H: number
  /** other | models | sliver | free | unknown */
  readonly Kind: string
}

const seg = (X: number, Y: number, W: number, H: number, Kind: string): GaugeSegment => ({ X, Y, W, H, Kind })

/** Go's integer division (truncating). */
const idiv = (a: number, b: number): number => Math.trunc(a / b)

/** gaugeSegments: other apps, then models, then free; a dashed rule without a reading. */
export const gaugeSegments = (other: number, models: number, capacity: number): Array<GaugeSegment> => {
  if (other < 0 || capacity <= 0) {
    return Array.from({ length: GAUGE_SEGMENT_COUNT }, (_, i) => seg(i * 10, GAUGE_HEIGHT / 2 - 1, 6, 2, "unknown"))
  }
  const count = (n: number): number =>
    n < GIB_FLOOR ? 0 : Math.max(1, idiv(n * GAUGE_SEGMENT_COUNT + idiv(capacity, 2), capacity))
  let o = count(other)
  let m = count(models)
  const sliver = models > 0 && models * GAUGE_SEGMENT_COUNT < idiv(capacity, 2)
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

/** The name shown for this computer: LOCALBASE_COMPUTER_NAME, else the hostname without ".local". */
export const computerName = (): string => {
  const n = (process.env.LOCALBASE_COMPUTER_NAME ?? "").trim()
  if (n !== "") return n
  let host = ""
  try {
    host = hostname()
  } catch {
    host = ""
  }
  if (host === "") return "This computer"
  return host.endsWith(".local") ? host.slice(0, -".local".length) : host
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

/** memoryRows: what the list shows, always adding up to total. */
export const memoryRows = (
  total: number,
  available: number,
  models: number
): readonly [shownModels: number, other: number, free: number] => {
  const shownModels = Math.min(Math.max(models, 0), total)
  const free = Math.min(Math.max(available, 0), total - shownModels)
  return [shownModels, total - shownModels - free, free]
}

/** The way forward when memory is short. */
export const stripAdvice = (pressure: string, settling: boolean): string => {
  if (settling) return ""
  switch (pressure) {
    case "critical":
      return "Free a loaded model or close other apps. You can still send, but a reply may not start."
    case "constrained":
      return "If a reply won’t start, free a loaded model or close other apps. You can still send."
  }
  return ""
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

/** personKey: a person's chats in their browser's storage, without who they are. */
export const personKey = (p: Principal | undefined): string => {
  if (p === undefined) return ""
  return createHash("sha256")
    .update(p.kind + "\x00" + p.id)
    .digest("hex")
    .slice(0, 16)
}

/** Go's fnv.New32a over a string's bytes. */
export const fnv32a = (s: string): number => {
  let h = 0x811c9dc5
  for (const b of new TextEncoder().encode(s)) {
    h ^= b
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

/** section: the top-level destination a page belongs to. */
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

/** initial: a name's first letter, upper-cased ("A" if none). */
export const initial = (name: string): string => {
  for (const ch of name.trim()) return ch.toUpperCase()
  return "A"
}

/** firstWords names something by how it begins. */
export const firstWords = (text: string): string => {
  const words = text.split(/\s+/).filter((w) => w !== "")
  const trim = (s: string) => s.replace(/[ .,;:!?]+$/, "")
  if (words.length <= 6) return trim(words.join(" "))
  return trim(words.slice(0, 6).join(" ")) + "…"
}

/** usesText says how much memory a model takes. */
export const usesText = (b: number): string => "Uses " + aboutGib(b) + " while running."

/** aboutGib is a figure for a sentence. */
export const aboutGib = (b: number): string => (b < GIB_FLOOR ? "less than 0.1 GiB" : "about " + gibText(b))

/** sizeText prints a download's size. */
export const sizeText = (b: number): string => (b < 1e9 ? `${toFixed(b / 1e6, 0)} MB` : `${toFixed(b / 1e9, 1)} GB`)

/** mayNotFitText says why a rough figure gives pause; a negative free is an unknown one. */
export const mayNotFitText = (needs: number, free: number): string => {
  let text = "May not fit"
  if (needs > 0) {
    text += ": " + aboutGib(needs) + " needed"
    if (free >= 0) text += ", this computer has " + gibText(free) + " free"
  }
  return text
}

/** mayNotFitDetail is the figures alone. */
export const mayNotFitDetail = (text: string): string =>
  text.startsWith("May not fit: a") ? "A" + text.slice("May not fit: a".length) + "." : ""

/** num groups digits with commas. */
export const num = (n: number): string => {
  let s = String(Math.trunc(n))
  for (let i = s.length - 3; i > 0; i -= 3) s = s.slice(0, i) + "," + s.slice(i)
  return s
}

/** pct: part of whole, one decimal. */
export const pct = (part: number, whole: number): string =>
  whole <= 0 ? "0" : toFixed((100 * Math.max(part, 0)) / whole, 1)

export const gb = (b: number): string => `${toFixed(b / 1e9, 1)} GB`

/** Go's strings.Fields. */
export const fields = (s: string): Array<string> =>
  s.split(/[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/).filter((w) => w !== "")

export { sprintf }

// ---- the discovery page's download choice (choice.go)

export interface DownloadChoice {
  readonly path: string
  readonly sizeBytes: number
  readonly quant: string | undefined
  /** fits | tight | wont-fit | "" (unknown) */
  readonly verdict: string
}

const LOW_QUALITY_RE = /(?:^|[-_])(?:IQ[12]|Q[12]|TQ[12])(?:_|$)/i
const AUXILIARY_RE = /(?:^|\/)(?:mtp[-_.]|mmproj[-_.]|projectors?\/)/i
const MTP_DIR_RE = /(?:^|\/)mtp\//i
const BALANCED_RE = /^Q[4568]/

/** lowQualityQuant reports very low-bit quantizations (1–2 bit). */
export const lowQualityQuant = (quant: string | undefined): boolean => quant !== undefined && LOW_QUALITY_RE.test(quant)

/** recommendedChoice: balanced Q4 with known headroom, never low-bit; -1 when none qualifies. */
export const recommendedChoice = (choices: ReadonlyArray<DownloadChoice>): number => {
  const rank = (c: DownloadChoice): number => {
    const quant = c.quant === undefined ? "" : c.quant.toUpperCase().replace(/^UD-/, "")
    const quality = quant === "Q4_K_M" ? 0 : quant === "Q4_K_XL" ? 1 : BALANCED_RE.test(quant) ? 2 : 3
    const fit = c.verdict === "fits" ? 0 : c.verdict === "tight" ? 1 : 2
    return fit * 10 + quality
  }
  let best = -1
  choices.forEach((c, i) => {
    if (c.quant === undefined || lowQualityQuant(c.quant) || AUXILIARY_RE.test(c.path) || MTP_DIR_RE.test(c.path))
      return
    if (best === -1 || rank(c) < rank(choices[best] as DownloadChoice)) best = i
  })
  return best
}

/** Go's strings.Compare on UTF-8 bytes (code point order). */
export const compareStrings = (a: string, b: string): number => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return Buffer.compare(x, y)
}

/** localeCompare approximates String.prototype.localeCompare for file paths. */
export const localeCompare = (a: string, b: string): number => {
  const c = compareStrings(a.toLowerCase(), b.toLowerCase())
  if (c !== 0) return c
  return -compareStrings(a, b)
}

/** orderedChoices: the recommendation first, then by size, then by path. */
export const orderedChoices = (choices: ReadonlyArray<DownloadChoice>): Array<number> => {
  const rec = recommendedChoice(choices)
  const idx = choices.map((_, i) => i)
  // Array.prototype.sort is stable, as sort.SliceStable.
  return idx.sort((ia, ib) => {
    const x = choices[ia] as DownloadChoice
    const y = choices[ib] as DownloadChoice
    if ((ia === rec) !== (ib === rec)) return ia === rec ? -1 : 1
    if (x.sizeBytes !== y.sizeBytes) return x.sizeBytes < y.sizeBytes ? -1 : 1
    return localeCompare(x.path, y.path) < 0 ? -1 : localeCompare(y.path, x.path) < 0 ? 1 : 0
  })
}

export interface CatalogIdentity {
  readonly id: string
  readonly name: string
  readonly displayName: string
  readonly source: string
  readonly qualificationState: string
  readonly trust: string
}

/** modelIdentity: a name without its quantization, "-gguf" or punctuation. */
export const modelIdentity = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[-_](?:ud[-_])?(?:i?q\d.*|bf16|f16)$/i, "")
    .replace(/[-_]gguf$/i, "")
    .replace(/[^a-z0-9]/g, "")

/** qualifiedCatalogMatch: the qualified catalog model for a Hub repository, or -1. */
export const qualifiedCatalogMatch = (repo: string, models: ReadonlyArray<CatalogIdentity>): number => {
  const slash = repo.lastIndexOf("/")
  const name = slash >= 0 ? repo.slice(slash + 1) : repo
  return models.findIndex((m) => {
    if (m.qualificationState !== "qualified" || (m.trust !== "" && m.trust !== "qualified")) return false
    const label = m.displayName === "" ? m.name : m.displayName
    return (
      m.source.replace(/\/$/, "") === "https://huggingface.co/" + repo || modelIdentity(label) === modelIdentity(name)
    )
  })
}

/** A catalog identity as templates read it (Go's catalogIdentity). */
export interface CatalogIdentityView {
  readonly ID: string
  readonly Name: string
  readonly DisplayName: string
  readonly Source: string
  readonly QualificationState: string
  readonly Trust: string
}

export const identityOf = (v: CatalogIdentityView): CatalogIdentity => ({
  id: v.ID,
  name: v.Name,
  displayName: v.DisplayName,
  source: v.Source,
  qualificationState: v.QualificationState,
  trust: v.Trust
})
