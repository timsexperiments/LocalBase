// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Lab runs: when the gateway serves detached runs, the Image and Transcribe requests become runs. The page shows each as an item in the results tray that polls
 * until the run ends, so leaving the page loses nothing; the tray is rebuilt from the person's runs
 * on every visit. The notes keep, in memory and bound to their owner, what a run was asked for and
 * what it made.
 */
import { randomBytes } from "node:crypto"
import { Effect, Semaphore } from "effect"
import * as Auth from "../auth/auth.ts"
import * as CatalogSpec from "../catalog/spec.ts"
import { type APIResult, apiErrorMessage, unloadingMessage } from "./api.ts"
import type { UI } from "./core.ts"
import { fileName, words } from "./funcs.ts"
import { type Req, type Res, httpError } from "./http.ts"
import { field, optionalNumber, parseJSON, records, str } from "./json.ts"
import { isObject } from "../shared/guards.ts"
import { type LabResult, RESULT_TTL, decodeBase64, labOutcome, ownerOf, results } from "./lab.ts"
import { type ImageRequest, IMAGE_SHAPES, changeByID, lookByID, nearestShape } from "./labimage.ts"
import { type SpeechJob, type WaveBar, speechItems } from "./labspeech.ts"
import { type LabSegment, type TranscriptRequest, languageName, noSpeech, segment } from "./labtranscript.ts"
import { type VideoRequest, readyVideoModels, videoItems } from "./labvideo.ts"

/** The media routes a Lab run may target, by tool. */
const LAB_TARGETS: Readonly<Record<string, string>> = {
  "/v1/images/generations": "image",
  "/v1/images/edits": "image",
  "/v1/audio/transcriptions": "transcribe",
  "/v1/audio/translations": "transcribe"
}

/** The part of a run object the tray uses. */
export interface LabRun {
  readonly ID: string
  readonly Target: string
  readonly Status: string
  readonly Reason: string
  readonly Model: string
  /** The error's code: a text or a whole number's digits; anything else is no code. */
  readonly Error: { readonly Code: string; readonly Message: string } | undefined
  /** ms since the epoch; 0 when the run has none. */
  readonly CreatedAt: number
  readonly EndedAt: number
}

export const decodeRun = (v: unknown): LabRun | undefined => {
  if (!isObject(v)) return undefined
  const time = (at: unknown) => (at === undefined || at === null ? 0 : Date.parse(str(at)))
  const createdAt = time(v.createdAt)
  if (Number.isNaN(createdAt)) return undefined
  const code = field(v.error, "code")
  return {
    ID: str(v.id),
    Target: str(v.target),
    Status: str(v.status),
    Reason: str(v.reason),
    Model: str(v.model),
    Error: isObject(v.error)
      ? { Code: typeof code === "number" ? String(code) : str(code), Message: str(v.error.message) }
      : undefined,
    CreatedAt: createdAt,
    EndedAt: time(v.endedAt) || 0
  }
}

export interface LabPicture {
  readonly Index: string
  /** The result that holds it. */
  readonly ID: string
  readonly URL: string
  /** Its name when saved. */
  readonly File: string
  readonly Seed: number
  Removed: boolean
}

/** The part of a note that is set or collected after it is made. */
export interface NoteData {
  result: string
  text: string
  image: ImageRequest | undefined
  video: VideoRequest | undefined
  /** A transcript's audio: a result id. */
  source: string
  transcript: TranscriptRequest | undefined
  language: string
  segments: Array<LabSegment>
  /** The recording had no words, so `text` stays empty. */
  silent: boolean
  pictures: Array<LabPicture>
  /** The run no longer has its result, so a picture that isn't kept any more can't be fetched again. */
  gone: boolean
  /** When the run goes, and its result with it (ms since the epoch). */
  until: number
}

/** What the tray remembers about a run, bound to its owner: the prompt as a caption, and its result. */
export interface LabNote {
  readonly owner: string
  readonly caption: string
  readonly prompt: string
  speech: SpeechJob | undefined
  /** ms since the epoch. */
  at: number
  readonly data: NoteData
  /** Two tabs polling one run collect it once. */
  readonly collecting: Semaphore.Semaphore
}

export const pictureOf = (d: NoteData, index: string): LabPicture | undefined =>
  d.pictures.find((p) => p.Index === index)

/** The notes kept, across everyone. Over it, whoever has the most loses their oldest. */
export const NOTE_LIMIT = 512

/** How long a note lasts: twice its result. A function, as lab.ts and this module import each other. */
const noteTTL = () => RESULT_TTL + RESULT_TTL

export class LabNotes {
  readonly items = new Map<string, LabNote>()

  get(owner: string, id: string): LabNote | undefined {
    const v = this.items.get(id)
    return v !== undefined && v.owner === owner && Date.now() - v.at < noteTTL() ? v : undefined
  }

  put(owner: string, id: string, prompt: string): void {
    const now = Date.now()
    for (const [k, v] of this.items) if (now - v.at > noteTTL()) this.items.delete(k)
    while (this.items.size >= NOTE_LIMIT) {
      const each = new Map<string, number>()
      for (const v of this.items.values()) each.set(v.owner, (each.get(v.owner) ?? 0) + 1)
      const most = Math.max(...each.values())
      let oldest: readonly [string, LabNote] | undefined
      for (const [k, v] of this.items) {
        if (each.get(v.owner) === most && (oldest === undefined || v.at < oldest[1].at)) oldest = [k, v]
      }
      if (oldest === undefined) break
      this.items.delete(oldest[0])
    }
    this.items.set(id, {
      owner,
      caption: caption(prompt),
      prompt,
      speech: undefined,
      at: now,
      data: {
        result: "",
        text: "",
        image: undefined,
        video: undefined,
        source: "",
        transcript: undefined,
        language: "",
        segments: [],
        silent: false,
        pictures: [],
        gone: false,
        until: 0
      },
      collecting: Semaphore.makeUnsafe(1)
    })
  }

  /** The person's note, whatever its age. */
  mine(owner: string, id: string): LabNote | undefined {
    const v = this.items.get(id)
    return v !== undefined && v.owner === owner ? v : undefined
  }

  setImage(owner: string, id: string, q: ImageRequest): void {
    const v = this.mine(owner, id)
    if (v !== undefined) v.data.image = { ...q }
  }

  setTranscript(owner: string, id: string, source: string, q: TranscriptRequest): void {
    const v = this.mine(owner, id)
    if (v !== undefined) {
      v.data.source = source
      v.data.transcript = q
    }
  }

  setVideo(owner: string, id: string, q: VideoRequest): void {
    const v = this.mine(owner, id)
    if (v !== undefined) v.data.video = { ...q }
  }

  drop(owner: string, id: string): void {
    if (this.items.get(id)?.owner === owner) this.items.delete(id)
  }

  /** The run that made one of a person's pictures, unless they removed it. */
  holding(owner: string, picture: string): readonly [id: string, note: LabNote] | undefined {
    for (const [id, v] of this.items)
      if (v.data.pictures.some((p) => p.ID === picture && !p.Removed) && this.get(owner, id) === v) return [id, v]
    return undefined
  }

  /** The ids of a person's video jobs. */
  videos(owner: string): Array<string> {
    const now = Date.now()
    const out: Array<string> = []
    for (const [id, v] of this.items) {
      if (v.owner === owner && v.data.video !== undefined && now - v.at < noteTTL()) out.push(id)
    }
    return out
  }

  speechJobs(owner: string): Map<string, LabNote> {
    const now = Date.now()
    const out = new Map<string, LabNote>()
    for (const [id, v] of this.items) {
      if (v.owner === owner && v.speech !== undefined && now - v.at < noteTTL()) out.set(id, v)
    }
    return out
  }
}

export const notesOf = (u: UI): LabNotes => u.keep("lab.notes", () => new LabNotes())

/** The gateway answers GET /_localbase/runs with a list. */
export const runsServed = (u: UI, r: Req) =>
  Effect.map(u.call(r, "GET", "/_localbase/runs", "", undefined), (res) => {
    if (res.status !== 200) return false
    return Array.isArray(field(parseJSON(res.body), "data"))
  })

const started = (u: UI, w: Res, v: LabItemView) => {
  w.headers.set("HX-Retarget", "#lab-items")
  w.headers.set("HX-Reswap", "afterbegin")
  return u.fragment(w, "lab", "lab-item", v)
}

export const decodeStarted = (res: APIResult): LabRun | undefined => {
  const run = decodeRun(parseJSON(res.body))
  return run === undefined || run.ID === "" ? undefined : run
}

/**
 * Starts path as a run and answers with its tray item; false means runs are not served and the caller should
 * call path directly.
 */
export const labStart = Effect.fnUntraced(function* (
  u: UI,
  r: Req,
  w: Res,
  path: string,
  ctype: string,
  prompt: string,
  body: Uint8Array,
  ...after: ReadonlyArray<(id: string) => void>
) {
  if (!(yield* runsServed(u, r))) return false
  const res = yield* u.call(r, "POST", "/_localbase/runs" + path, ctype, body)
  const msg = apiErrorMessage(res)
  if (msg !== "") {
    yield* labOutcome(u, r, w, { Error: msg })
    return true
  }
  const run = decodeStarted(res)
  if (run === undefined) {
    yield* labOutcome(u, r, w, { Error: "LocalBase did not start the request. Try again." })
    return true
  }
  notesOf(u).put(ownerOf(u, r), run.ID, prompt)
  for (const fn of after) fn(run.ID)
  yield* started(u, w, yield* labItem(u, r, run))
  return true
})

export interface LabItemView {
  ID: string
  Tool: string
  Status: string
  Caption: string
  Message: string
  /** To try again (empty for a file). */
  Prompt: string
  /** Just started: its skeleton may shimmer once. */
  Fresh: boolean
  Size: string
  Shape: string
  Look: string
  LookName: string
  Model: string
  /** "" when it isn't known. */
  Seed: string
  /** Started from a picture. */
  Edited: boolean
  From: string
  Change: string
  ChangeName: string
  /** A batch's pictures, without deleted ones. */
  Pictures: Array<LabPicture> | undefined
  /** Placeholders while it is made. */
  Tiles: Array<number> | undefined
  Image: string
  /** A video can start from its pictures. */
  Animate: boolean
  Audio: string
  Transcript: string
  Ago: string
  Active: boolean
  /** ms since the epoch, for the order. */
  At: number
  Video: string
  Thumb: string
  Announce: string
  Again: boolean
  /** Made, but it couldn't be fetched this time. */
  Reload: boolean
  Slow: boolean
  NeedsMemory: boolean
  Elapsed: string
  Limit: string
  VoiceName: string
  /** A video's or speech's name when saved. */
  File: string
  Length: string
  Segments: Array<LabSegment> | undefined
  Source: string
  Language: string
  Translated: boolean
  /** A transcript whose lines are being corrected. */
  Editing: boolean
  Part: number
  Parts: number
  Bars: Array<WaveBar> | undefined
}

export const itemView = (v: Partial<LabItemView>): LabItemView => ({
  ID: "",
  Tool: "",
  Status: "",
  Caption: "",
  Message: "",
  Prompt: "",
  Fresh: false,
  Size: "",
  Shape: "",
  Look: "",
  LookName: "",
  Model: "",
  Seed: "",
  Edited: false,
  From: "",
  Change: "",
  ChangeName: "",
  Pictures: undefined,
  Tiles: undefined,
  Image: "",
  Animate: false,
  Audio: "",
  Transcript: "",
  Ago: "",
  Active: false,
  At: 0,
  Video: "",
  Thumb: "",
  Announce: "",
  Again: false,
  Reload: false,
  Slow: false,
  NeedsMemory: false,
  Elapsed: "",
  Limit: "",
  VoiceName: "",
  File: "",
  Length: "",
  Segments: undefined,
  Source: "",
  Language: "",
  Translated: false,
  Editing: false,
  Part: 0,
  Parts: 0,
  Bars: undefined,
  ...v
})

export const agoText = (t: number, now: number): string => {
  if (t === 0) return ""
  const d = now - t
  const minute = 60_000
  const hour = 60 * minute
  if (d < minute) return "just now"
  if (d < hour) return `${Math.trunc(d / minute)} min ago`
  if (d < 24 * hour) return `${Math.trunc(d / hour)} h ago`
  return `${Math.trunc(d / hour / 24)} d ago`
}

const IN_PROGRESS: Readonly<Record<string, string>> = { image: "Making the image…", transcribe: "Transcribing…" }

/** Describes a run for the tray, collecting its result the first time it is seen completed. */
export const labItem = Effect.fnUntraced(function* (u: UI, r: Req, run: LabRun) {
  const owner = ownerOf(u, r)
  const notes = notesOf(u)
  const tool = LAB_TARGETS[run.Target] ?? ""
  const v = itemView({
    ID: run.ID,
    Tool: tool,
    Status: run.Status,
    Active: run.Status === "queued" || run.Status === "in_progress",
    At: run.CreatedAt,
    Ago: agoText(run.CreatedAt, Date.now())
  })
  let note = notes.get(owner, run.ID)
  if (note !== undefined) {
    const d = note.data
    v.Caption = note.caption
    v.Prompt = note.prompt
    if (d.source !== "") v.Source = "/app/lab/results/" + d.source
    v.Translated = d.transcript?.Translate === true
    v.Again = d.source !== "" && results(u).get(owner, d.source) !== undefined
    const q = d.image
    if (q !== undefined) {
      v.Size = q.Size
      v.Look = q.Look
      v.LookName = lookByID(q.Look).Name
      v.Seed = String(q.Seed)
      for (const [shape, sizes] of Object.entries(IMAGE_SHAPES)) {
        if (sizes.standard === q.Size || sizes.large === q.Size) v.Shape = shape
      }
      if (v.Shape === "") v.Shape = nearestShape(q.Size)
      v.Model = q.Model
      if (q.Source !== "") {
        v.Edited = true
        v.Change = q.Change
        v.ChangeName = changeByID(q.Change).Name
        if (results(u).get(owner, q.Source) !== undefined) v.From = "/app/lab/results/" + q.Source
      }
    }
  }
  if (v.Model === "") v.Model = run.Model
  if (v.Model !== "" && u.d.catalog !== undefined) {
    const s = u.d.catalog.byId(v.Model)
    if (s !== undefined) v.Model = CatalogSpec.name(s)
  }
  const n = note?.data.image?.N ?? 0
  v.Tiles = new Array<number>(n > 1 ? n : 1).fill(0)
  switch (run.Status) {
    case "queued":
      v.Message = "Waiting to start…"
      break
    case "in_progress":
      v.Message = IN_PROGRESS[tool] ?? ""
      break
    case "cancelled":
      v.Message = "Stopped."
      break
    case "interrupted":
      v.Message = "LocalBase restarted before this finished, and the result was not kept. Generate it again."
      if (run.Reason === "memory_pressure")
        v.Message = "This stopped because the computer ran low on memory. Try again when there is room."
      else if (run.Reason === "max_duration") v.Message = "This ran for the maximum time and was stopped."
      break
    case "failed":
      v.Message = "This did not finish."
      if (run.Error !== undefined && run.Error.Code === "model_unloading") v.Message = unloadingMessage
      else if (run.Error !== undefined && run.Error.Message !== "") v.Message = run.Error.Message
      break
    case "completed": {
      if (note === undefined) {
        notes.put(owner, run.ID, "")
        note = notes.get(owner, run.ID) as LabNote
      }
      const held = note
      let missing: Missing | undefined
      // Two tabs may poll the same run: collect once. Only this note waits for it.
      yield* held.collecting.withPermit(
        Effect.gen(function* () {
          const d = held.data
          if (d.result === "" && d.text === "" && !d.silent && d.pictures.length === 0)
            missing = yield* collect(u, r, run, tool, held)
        })
      )
      const d = held.data
      const left = d.pictures.filter((p) => !p.Removed)
      // One that is only pushed out is fetched again when the page asks for it.
      const pictures = d.gone ? left.filter((p) => results(u).get(owner, p.ID) !== undefined) : left
      v.Pictures = pictures
      if (tool === "image" && pictures.length > 0) {
        v.Image = (pictures[0] as LabPicture).URL
        if (pictures.length < left.length) v.Message = "Some of these pictures are no longer available."
        v.Animate = Auth.can(u.caller(r), "inference:video") && readyVideoModels(u).some((m) => m.Image)
      } else if (d.silent) v.Message = noSpeech(v.Caption)
      else if (d.text !== "") {
        v.Transcript = d.text
        v.Segments = [...d.segments]
        v.Language = languageName(d.language)
      } else if (d.result !== "" && tool === "image") v.Image = "/app/lab/results/" + d.result
      else if (d.result !== "") v.Audio = "/app/lab/results/" + d.result
      else {
        v.Status = "failed"
        v.Reload = missing === "later"
        v.Message = v.Reload ? "The result couldn’t be loaded." : "The result is no longer available."
      }
    }
  }
  v.Announce = v.Message
  if (v.Image !== "")
    v.Announce = v.Pictures !== undefined && v.Pictures.length > 1 ? "The pictures are ready." : "The picture is ready."
  return v
})

/** Why a finished run's result didn't come: the run has none any more, or it may come the next time. */
type Missing = "gone" | "later"

/** Whether a picture's run still has it. */
const stillMade = (d: NoteData, p: LabPicture) => () => !p.Removed && !d.gone && Date.now() < d.until

const resultOf = (u: UI, r: Req, id: string) =>
  Effect.map(u.call(r, "GET", "/_localbase/runs/" + id + "/result", "", undefined), (res): APIResult | Missing =>
    res.status === 200 ? res : [404, 409, 410].includes(res.status) ? "gone" : "later"
  )

/**
 * A kept result. A person's newer results push out older ones, so a picture that isn't kept any more is fetched
 * again from its run, once for each request, unless the person removed it.
 */
export const keptResult = Effect.fnUntraced(function* (u: UI, r: Req, id: string) {
  const owner = ownerOf(u, r)
  const store = results(u)
  const kept = store.get(owner, id)
  if (kept !== undefined) return kept
  const [run, note] = notesOf(u).holding(owner, id) ?? []
  if (run === undefined || note === undefined) return "gone"
  return yield* note.collecting.withPermit(
    Effect.gen(function* () {
      const d = note.data
      // Another request may have brought it back, or found that it is gone.
      const back = store.get(owner, id)
      if (back !== undefined) return back
      if (d.gone) return "gone"
      const res = yield* resultOf(u, r, run)
      if (res === "later") return res
      d.gone = res === "gone"
      if (res === "gone") return res
      const made = records(field(parseJSON(res.body), "data"))
      let found: LabResult | Missing = "gone"
      for (const p of d.pictures) {
        const body = p.Removed ? undefined : decodeBase64(str(made[Number(p.Index)]?.b64_json))
        if (body === undefined) continue
        if (store.get(owner, p.ID) === undefined) store.putAs(p.ID, owner, PNG, body, stillMade(d, p))
        if (p.ID === id) found = { owner, ctype: PNG, body, at: Date.now() }
      }
      return found
    })
  )
})

const PNG = "image/png"

/** Reads a completed run's result into the result store, or says why it didn't come. */
const collect = Effect.fnUntraced(function* (u: UI, r: Req, run: LabRun, tool: string, note: LabNote) {
  const res = yield* resultOf(u, r, run.ID)
  if (typeof res === "string") return res
  const owner = ownerOf(u, r)
  const seed = note.data.image
  const out = parseJSON(res.body)
  switch (tool) {
    case "image": {
      const made = records(field(out, "data"))
      const d = note.data
      d.until = (run.EndedAt || run.CreatedAt || note.at) + RESULT_TTL
      made.forEach((one, i) => {
        const img = decodeBase64(str(one.b64_json))
        if (img === undefined) return
        const id = randomBytes(16).toString("hex")
        const pic: LabPicture = {
          Index: String(i),
          ID: id,
          URL: "/app/lab/results/" + id,
          File: fileName(note.caption, "picture", "png", made.length > 1 ? i + 1 : undefined),
          Seed: optionalNumber(one.seed) ?? (seed === undefined ? 0 : seed.Seed + i),
          Removed: false
        }
        d.pictures.push(pic)
        results(u).putAs(id, owner, PNG, img, stillMade(d, pic))
      })
      return undefined
    }
    case "transcribe": {
      const text = str(field(out, "text")).trim()
      const segments: Array<LabSegment> = []
      for (const seg of records(field(out, "segments"))) {
        const t = str(seg.text).trim()
        if (t !== "") segments.push(segment(optionalNumber(seg.start) ?? 0, optionalNumber(seg.end) ?? 0, t))
      }
      note.data.text = text
      note.data.silent = text === ""
      note.data.language = str(field(out, "language"))
      note.data.segments.push(...segments)
    }
  }
  return undefined
})

export const labRuns = Effect.fnUntraced(function* (u: UI, r: Req) {
  const res = yield* u.call(r, "GET", "/_localbase/runs", "", undefined)
  const out: Array<LabItemView> = []
  if (res.status === 200) {
    for (const listed of records(field(parseJSON(res.body), "data"))) {
      const run = decodeRun(listed)
      if (run !== undefined && (LAB_TARGETS[run.Target] ?? "") !== "") out.push(yield* labItem(u, r, run))
    }
  }
  const p = u.caller(r)
  if (Auth.can(p, "inference:video")) out.push(...(yield* videoItems(u, r)))
  out.push(...speechItems(u, r))
  return out.sort((a, b) => b.At - a.At)
})

/**
 * Separates runs that didn't finish and have nothing left to show. A run outlives the in-memory note that
 * held its words, so after a restart it has no prompt; one line says so.
 */
export const splitLost = (items: ReadonlyArray<LabItemView>) => {
  const kept: Array<LabItemView> = []
  const lost: Array<LabItemView> = []
  for (const it of items) (it.Status === "interrupted" && it.Caption === "" ? lost : kept).push(it)
  return { kept, lost }
}

/** Dismisses one tool's lost runs. */
export const labRunsClearLost = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const { lost } = splitLost(yield* labRuns(u, r))
  for (const it of lost) {
    if (it.Tool === r.postFormValue("tool")) yield* u.call(r, "DELETE", "/_localbase/runs/" + it.ID, "", undefined)
  }
  w.headers.set("Content-Type", "text/html; charset=utf-8")
})

/** Re-renders one tray item (it polls while the run is active). */
export const labRunGet = (u: UI, r: Req, w: Res) => labRunRender(u, r, w, r.pathValue("id"))

/** A person's run as the gateway has it: "gone" once it is dismissed or expired, "later" if it can't be read now. */
export const findRun = (u: UI, r: Req, id: string) =>
  Effect.map(u.call(r, "GET", "/_localbase/runs/" + id, "", undefined), (res): LabRun | Missing => {
    if (res.status !== 200) return res.status === 404 ? "gone" : "later"
    const run = decodeRun(parseJSON(res.body))
    return run === undefined || (LAB_TARGETS[run.Target] ?? "") === "" ? "gone" : run
  })

const labRunRender = Effect.fnUntraced(function* (u: UI, r: Req, w: Res, id: string) {
  const run = yield* findRun(u, r, id)
  // Nothing is swapped for an error, so the item stays as it is.
  if (run === "later") return httpError(w, "This couldn’t be loaded. Try again.", 503)
  if (run === "gone") {
    // Dismissed or expired: the item leaves the tray.
    w.headers.set("Content-Type", "text/html; charset=utf-8")
    return
  }
  yield* u.fragment(w, "lab", "lab-item", yield* labItem(u, r, run))
})

/** Cancels the run on the gateway. */
export const labRunStop = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const id = r.pathValue("id")
  yield* u.call(r, "POST", "/_localbase/runs/" + id + "/cancel", "", undefined)
  yield* labRunRender(u, r, w, id)
})

/** Dismisses a run and drops it from the tray; one picture of a batch goes on its own. */
export const labRunRemove = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const id = r.pathValue("id")
  const owner = ownerOf(u, r)
  const note = notesOf(u).mine(owner, id)
  const remove = (p: LabPicture) => {
    p.Removed = true
    results(u).forget(owner, p.ID)
  }
  if (note !== undefined) {
    const p = pictureOf(note.data, r.postFormValue("picture"))
    if (p !== undefined) remove(p)
    const left = note.data.pictures.filter((x) => !x.Removed).length
    if (left > 0 && r.postFormValue("picture") !== "") return yield* labRunRender(u, r, w, id)
  }
  const res = yield* u.call(r, "DELETE", "/_localbase/runs/" + id, "", undefined)
  if (res.status !== 200 && res.status !== 404) return httpError(w, "This couldn’t be removed. Try again.", 503)
  if (note !== undefined) {
    note.data.pictures.forEach(remove)
    notesOf(u).drop(owner, id)
    // A transcript made again has the same recording.
    const { source } = note.data
    if (![...notesOf(u).items.values()].some((n) => n.data.source === source)) results(u).forget(owner, source)
  }
  w.headers.set("Content-Type", "text/html; charset=utf-8")
})

export const caption = (s: string): string => {
  const one = words(s).join(" ")
  const runes = [...one]
  return runes.length > 120 ? runes.slice(0, 119).join("") + "…" : one
}
