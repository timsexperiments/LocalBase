// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Lab runs (labruns.go, DESIGN §22.10): when the gateway serves detached runs (§21.9), the Image and
 * Transcribe requests become runs. The page shows each as an item in the results tray that polls
 * until the run ends, so leaving the page loses nothing; the tray is rebuilt from the person's runs
 * on every visit. The notes keep, in memory and bound to their owner, what a run was asked for and
 * what it made.
 */
import { Effect, Semaphore } from "effect"
import * as Auth from "../auth/auth.ts"
import * as CatalogSpec from "../catalog/spec.ts"
import { type APIResult, type UI, apiError, parseJSON, unloadingMessage } from "./core.ts"
import { fields } from "./funcs.ts"
import { type Req, type Res } from "./http.ts"
import { RESULT_TTL, decodeBase64, goField, goString, labOutcome, ownerOf, results } from "./lab.ts"
import { type ImageRequest, IMAGE_SHAPES, changeByID, lookByID } from "./labimage.ts"
import { type SpeechJob, type WaveBar, speechItems } from "./labspeech.ts"
import { type LabSegment, languageName, segment } from "./labtranscript.ts"
import { type VideoRequest, videoItems } from "./labvideo.ts"

/** The media routes a Lab run may target, by tool. */
export const LAB_TARGETS: Readonly<Record<string, string>> = {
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
}

/** decodeRun reads a run as Go's json into labRun does; undefined when Go's would fail. */
export const decodeRun = (v: unknown): LabRun | undefined => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined
  const str = (name: string): string | undefined => {
    const x = goField(v, name)
    if (x === undefined || x === null) return ""
    return typeof x === "string" ? x : undefined
  }
  const id = str("id")
  const target = str("target")
  const status = str("status")
  const reason = str("reason")
  const model = str("model")
  if (id === undefined || target === undefined || status === undefined || reason === undefined || model === undefined)
    return undefined
  let createdAt = 0
  const c = goField(v, "createdAt")
  if (typeof c === "string") {
    createdAt = Date.parse(c)
    if (Number.isNaN(createdAt)) return undefined
  } else if (c !== undefined && c !== null) return undefined
  let error: LabRun["Error"]
  const e = goField(v, "error")
  if (typeof e === "object" && e !== null && !Array.isArray(e)) {
    const code = goField(e, "code")
    const message = goField(e, "message")
    error = {
      Code: typeof code === "string" ? code : typeof code === "number" ? String(code) : "",
      Message: typeof message === "string" ? message : ""
    }
  } else if (e !== undefined && e !== null) return undefined
  return { ID: id, Target: target, Status: status, Reason: reason, Model: model, Error: error, CreatedAt: createdAt }
}

/** One image of a result. */
export interface LabPicture {
  readonly Index: string
  readonly URL: string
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
  translated: boolean
  language: string
  segments: Array<LabSegment>
  pictures: Array<LabPicture>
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

/** picture finds a picture by its index in the batch. */
export const pictureOf = (d: NoteData, index: string): LabPicture | undefined =>
  d.pictures.find((p) => p.Index === index)

/** The notes kept, across everyone. */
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
    // Notes are small; the cap only stops them growing without end (03-M1). The oldest goes first.
    while (this.items.size >= NOTE_LIMIT) {
      let oldest: string | undefined
      for (const [k, v] of this.items) {
        if (oldest === undefined || v.at < (this.items.get(oldest) as LabNote).at) oldest = k
      }
      if (oldest === undefined) break
      this.items.delete(oldest)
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
        translated: false,
        language: "",
        segments: [],
        pictures: []
      },
      collecting: Semaphore.makeUnsafe(1)
    })
  }

  /** mine is the person's note, whatever its age. */
  mine(owner: string, id: string): LabNote | undefined {
    const v = this.items.get(id)
    return v !== undefined && v.owner === owner ? v : undefined
  }

  setImage(owner: string, id: string, q: ImageRequest): void {
    const v = this.mine(owner, id)
    if (v !== undefined) v.data.image = { ...q }
  }

  setTranscript(owner: string, id: string, source: string, translated: boolean): void {
    const v = this.mine(owner, id)
    if (v !== undefined) {
      v.data.source = source
      v.data.translated = translated
    }
  }

  setVideo(owner: string, id: string, q: VideoRequest): void {
    const v = this.mine(owner, id)
    if (v !== undefined) v.data.video = { ...q }
  }

  drop(owner: string, id: string): void {
    if (this.items.get(id)?.owner === owner) this.items.delete(id)
  }

  /** videos are the ids of a person's video jobs. */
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

/** The UI's notes. */
export const notesOf = (u: UI): LabNotes => u.keep("lab.notes", () => new LabNotes())

/** runsServed: the gateway answers GET /_localbase/runs with a list. */
export const runsServed = (u: UI, r: Req) =>
  Effect.map(u.call(r, "GET", "/_localbase/runs", "", undefined), (res) => {
    if (res.status !== 200) return false
    const p = parseJSON(res.body)
    return p.ok && Array.isArray(goField(p.value, "data"))
  })

const started = (u: UI, r: Req, w: Res, v: LabItemView) => {
  w.headers.set("HX-Retarget", "#lab-items")
  w.headers.set("HX-Reswap", "afterbegin")
  return u.fragment(r, w, "lab", "lab-item", v)
}

/** decodeStarted reads a started run; undefined when it isn't one. */
export const decodeStarted = (res: APIResult): LabRun | undefined => {
  const p = parseJSON(res.body)
  const run = p.ok ? decodeRun(p.value) : undefined
  return run === undefined || run.ID === "" ? undefined : run
}

/**
 * labStart starts path as a run and answers with its tray item; false means runs are not served and
 * the caller should call path directly.
 */
export const labStart = (
  u: UI,
  r: Req,
  w: Res,
  path: string,
  ctype: string,
  prompt: string,
  body: Uint8Array,
  ...after: ReadonlyArray<(id: string) => void>
) =>
  Effect.gen(function* () {
    if (!(yield* runsServed(u, r))) return false
    const res = yield* u.call(r, "POST", "/_localbase/runs" + path, ctype, body)
    const msg = apiError(res)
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
    yield* started(u, r, w, yield* labItem(u, r, run))
    return true
  })

/** One tray item, with Go's field names. */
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
  Seed: number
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
  Slow: boolean
  NeedsMemory: boolean
  Elapsed: string
  Limit: string
  VoiceName: string
  Length: string
  Segments: Array<LabSegment> | undefined
  Source: string
  Language: string
  Translated: boolean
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
  Seed: 0,
  Edited: false,
  From: "",
  Change: "",
  ChangeName: "",
  Pictures: undefined,
  Tiles: undefined,
  Image: "",
  Audio: "",
  Transcript: "",
  Ago: "",
  Active: false,
  At: 0,
  Video: "",
  Thumb: "",
  Announce: "",
  Again: false,
  Slow: false,
  NeedsMemory: false,
  Elapsed: "",
  Limit: "",
  VoiceName: "",
  Length: "",
  Segments: undefined,
  Source: "",
  Language: "",
  Translated: false,
  Part: 0,
  Parts: 0,
  Bars: undefined,
  ...v
})

/** agoText is how long ago something happened, in words. */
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

/** labItem describes a run for the tray, collecting its result the first time it is seen completed. */
export const labItem = (u: UI, r: Req, run: LabRun) =>
  Effect.gen(function* () {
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
      v.Translated = d.translated
      const q = d.image
      if (q !== undefined) {
        v.Size = q.Size
        v.Look = q.Look
        v.LookName = lookByID(q.Look).Name
        v.Seed = q.Seed
        for (const [shape, sizes] of Object.entries(IMAGE_SHAPES)) {
          if (sizes.standard === q.Size || sizes.large === q.Size) v.Shape = shape
        }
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
        // Two tabs may poll the same run: collect once. Only this note waits for it.
        yield* held.collecting.withPermit(
          Effect.gen(function* () {
            const d = held.data
            if (d.result === "" && d.text === "" && d.pictures.length === 0) yield* collect(u, r, run, tool, held)
          })
        )
        const d = held.data
        const pictures = d.pictures.filter((p) => !p.Removed)
        v.Pictures = pictures.length === 0 ? undefined : pictures
        if (tool === "image" && pictures.length > 0) v.Image = (pictures[0] as LabPicture).URL
        else if (d.text !== "" || tool === "transcribe") {
          v.Transcript = d.text
          v.Segments = d.segments.length === 0 ? undefined : [...d.segments]
          v.Language = languageName(d.language)
        } else if (d.result !== "" && tool === "image") v.Image = "/app/lab/results/" + d.result
        else if (d.result !== "") v.Audio = "/app/lab/results/" + d.result
        else {
          v.Status = "failed"
          v.Message = "The result is no longer available."
        }
      }
    }
    return v
  })

/** collect reads a completed run's result into the result store. */
const collect = (u: UI, r: Req, run: LabRun, tool: string, note: LabNote) =>
  Effect.gen(function* () {
    const res = yield* u.call(r, "GET", "/_localbase/runs/" + run.ID + "/result", "", undefined)
    if (res.status !== 200) return
    const owner = ownerOf(u, r)
    const seed = note.data.image
    const p = parseJSON(res.body)
    const out = p.ok ? p.value : undefined
    switch (tool) {
      case "image": {
        const data = goField(out, "data")
        if (!Array.isArray(data)) return
        data.forEach((d: unknown, i: number) => {
          const img = decodeBase64(goString(d, "b64_json"))
          if (img === undefined) return
          const s = goField(d, "seed")
          const pic: LabPicture = {
            Index: String(i),
            URL: "/app/lab/results/" + results(u).put(owner, "image/png", img),
            Seed: typeof s === "number" ? s : seed !== undefined ? seed.Seed + i : 0,
            Removed: false
          }
          note.data.pictures.push(pic)
        })
        return
      }
      case "transcribe": {
        let text = goString(out, "text").trim()
        if (text === "") text = "(No speech was recognized.)"
        const segments: Array<LabSegment> = []
        const raw = goField(out, "segments")
        if (Array.isArray(raw)) {
          for (const seg of raw) {
            const t = goString(seg, "text").trim()
            const start = goField(seg, "start")
            const end = goField(seg, "end")
            if (t !== "")
              segments.push(segment(typeof start === "number" ? start : 0, typeof end === "number" ? end : 0, t))
          }
        }
        note.data.text = text
        note.data.language = goString(out, "language")
        note.data.segments.push(...segments)
      }
    }
  })

/** labRuns are the person's Lab runs, newest first. */
export const labRuns = (u: UI, r: Req) =>
  Effect.gen(function* () {
    const res = yield* u.call(r, "GET", "/_localbase/runs", "", undefined)
    const out: Array<LabItemView> = []
    if (res.status === 200) {
      const p = parseJSON(res.body)
      const data = p.ok ? goField(p.value, "data") : undefined
      const runs = Array.isArray(data) ? data.map(decodeRun) : []
      if (p.ok && !runs.includes(undefined)) {
        for (const run of runs as Array<LabRun>) {
          if ((LAB_TARGETS[run.Target] ?? "") !== "") out.push(yield* labItem(u, r, run))
        }
      }
    }
    const p = u.caller(r)
    if (Auth.can(p, "inference:video")) out.push(...(yield* videoItems(u, r)))
    out.push(...speechItems(u, r))
    return out
      .map((v, i) => [v, i] as const)
      .sort(([a, i], [b, j]) => b.At - a.At || i - j)
      .map(([v]) => v)
  })

/**
 * splitLost separates runs that didn't finish and have nothing left to show. A run outlives the
 * in-memory note that held its words, so after a restart it has no prompt; one line says so.
 */
export const splitLost = (items: ReadonlyArray<LabItemView>) => {
  const kept: Array<LabItemView> = []
  const lost: Array<LabItemView> = []
  for (const it of items) (it.Status === "interrupted" && it.Caption === "" ? lost : kept).push(it)
  return { kept, lost }
}

/** labRunsClearLost dismisses one tool's lost runs. */
export const labRunsClearLost = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const { lost } = splitLost(yield* labRuns(u, r))
    for (const it of lost) {
      if (it.Tool === r.postFormValue("tool")) yield* u.call(r, "DELETE", "/_localbase/runs/" + it.ID, "", undefined)
    }
    w.headers.set("Content-Type", "text/html; charset=utf-8")
  })

/** labRunGet re-renders one tray item (it polls while the run is active). */
export const labRunGet = (u: UI, r: Req, w: Res) => labRunRender(u, r, w, r.pathValue("id"))

export const labRunRender = (u: UI, r: Req, w: Res, id: string) =>
  Effect.gen(function* () {
    const res = yield* u.call(r, "GET", "/_localbase/runs/" + id, "", undefined)
    const p = parseJSON(res.body)
    const run = res.status === 200 && p.ok ? decodeRun(p.value) : undefined
    if (run === undefined || (LAB_TARGETS[run.Target] ?? "") === "") {
      // Gone (dismissed or expired): the item leaves the tray.
      w.headers.set("Content-Type", "text/html; charset=utf-8")
      return
    }
    yield* u.fragment(r, w, "lab", "lab-item", yield* labItem(u, r, run))
  })

/** labRunStop is Stop: the run is cancelled on the gateway. */
export const labRunStop = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const id = r.pathValue("id")
    yield* u.call(r, "POST", "/_localbase/runs/" + id + "/cancel", "", undefined)
    yield* labRunRender(u, r, w, id)
  })

/** labRunRemove dismisses a run and drops it from the tray; one picture of a batch goes on its own. */
export const labRunRemove = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const id = r.pathValue("id")
    const note = notesOf(u).get(ownerOf(u, r), id)
    if (note !== undefined) {
      const p = pictureOf(note.data, r.postFormValue("picture"))
      if (p !== undefined) p.Removed = true
      const left = note.data.pictures.filter((x) => !x.Removed).length
      if (left > 0 && r.postFormValue("picture") !== "") return yield* labRunRender(u, r, w, id)
    }
    yield* u.call(r, "DELETE", "/_localbase/runs/" + id, "", undefined)
    w.headers.set("Content-Type", "text/html; charset=utf-8")
  })

/** caption is a prompt shortened for the tray. */
export const caption = (s: string): string => {
  const one = fields(s).join(" ")
  const runes = [...one]
  return runes.length > 120 ? runes.slice(0, 119).join("") + "…" : one
}
