// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Studio's tools (lab.go): each form posts to a UI handler that calls the API route in-process
 * as the signed-in person (Deps.call), so the page gets exactly the API's validation and errors.
 * Generated media is kept briefly in a result store, bound to its owner, so the page can play or
 * show it from 'self'. The tray's notes (labruns.ts), the Image, Speech, Transcribe and Video tools
 * live beside it.
 */
import { randomBytes } from "node:crypto"
import { Effect } from "effect"
import * as Auth from "../auth/auth.ts"
import * as CatalogSpec from "../catalog/spec.ts"
import { type Data, type UI, apiError } from "./core.ts"
import { type Req, type Res, formFile, notFound, serveContent } from "./http.ts"
import { IMAGE_CHANGES, IMAGE_LOOKS, imageEdits, imageForm, imageBody, randomSeed, startImages } from "./labimage.ts"
import { type LabItemView, labRuns, labStart, notesOf, splitLost } from "./labruns.ts"
import { voiceChoices, voiceClones } from "./labspeech.ts"
import { TRANSCRIPT_LANGUAGES, sttModels, transcriptCaption } from "./labtranscript.ts"
import { readyVideoModels, recentPictures } from "./labvideo.ts"
import { multipartBody } from "./multipart.ts"
import { searchModels } from "./search.ts"
import { STUDIO_NAMES, decisionModels, installedOnly, toolAvailable } from "./studio.ts"
import { voiceData } from "./voices.ts"

// ---- the result store

/** One kept result. */
export interface LabResult {
  readonly owner: string
  readonly ctype: string
  readonly body: Uint8Array
  /** When it was kept, in ms. */
  readonly at: number
}

/** Batches of up to four. */
export const RESULT_LIMIT = 48
export const RESULT_TTL = 30 * 60 * 1000
/** Every result body held in memory, on a computer that is also running the models (03-M1). */
export const RESULT_BYTES = 256 << 20
/** One person's share, so one person's results never push out someone else's. */
export const RESULT_BYTES_EACH = 128 << 20

/** The results, bounded by count, bytes and age, each bound to the person who made it. */
export class ResultStore {
  readonly items = new Map<string, LabResult>()
  /** Oldest first. */
  order: Array<string> = []
  bytes = 0
  readonly each = new Map<string, number>()

  put(owner: string, ctype: string, body: Uint8Array): string {
    const id = randomBytes(16).toString("hex")
    this.putAs(id, owner, ctype, body)
    return id
  }

  /**
   * putAs keeps body under id. Expired results go first; then, oldest first, the person's own until
   * they are within their share, then anyone's while the whole store is over its count or bytes.
   */
  putAs(id: string, owner: string, ctype: string, body: Uint8Array): void {
    this.drop(id)
    const now = Date.now()
    for (const k of [...this.order]) {
      const it = this.items.get(k)
      if (it !== undefined && now - it.at > RESULT_TTL) this.drop(k)
    }
    this.items.set(id, { owner, ctype, body, at: now })
    this.order.push(id)
    this.bytes += body.length
    this.each.set(owner, (this.each.get(owner) ?? 0) + body.length)
    for (let i = 0; (this.each.get(owner) ?? 0) > RESULT_BYTES_EACH && i < this.order.length;) {
      const k = this.order[i] as string
      if (this.items.get(k)?.owner === owner) {
        this.drop(k)
        continue
      }
      i++
    }
    while (this.order.length > 0 && (this.order.length > RESULT_LIMIT || this.bytes > RESULT_BYTES)) {
      this.drop(this.order[0] as string)
    }
  }

  /** forget drops the person's result under id, if it is theirs. */
  forget(owner: string, id: string): void {
    if (this.items.get(id)?.owner === owner) this.drop(id)
  }

  drop(id: string): void {
    const r = this.items.get(id)
    if (r === undefined) return
    this.items.delete(id)
    this.order = this.order.filter((k) => k !== id)
    this.bytes -= r.body.length
    const left = (this.each.get(r.owner) ?? 0) - r.body.length
    if (left <= 0) this.each.delete(r.owner)
    else this.each.set(r.owner, left)
  }

  get(owner: string, id: string): LabResult | undefined {
    const r = this.items.get(id)
    if (r === undefined || r.owner !== owner || Date.now() - r.at > RESULT_TTL) return undefined
    return r
  }
}

/** The UI's result store. */
export const results = (u: UI): ResultStore => u.keep("lab.results", () => new ResultStore())

/** Who owns what a request makes (Go's caller(r).OwnerID()). */
export const ownerOf = (u: UI, r: Req): string => Auth.ownerId(u.caller(r))

// ---- models and voices

/** A model a tool offers. */
export interface LabModel {
  readonly ID: string
  readonly Name: string
  readonly Active: boolean
  /** A transcription model that hears English only. */
  EnglishOnly: boolean
  /** A picture model that can start from a picture. */
  Edits: boolean
}

/** labModels are the selected models of a kind, the active one first. */
export const labModels = (u: UI, kind: string): Array<LabModel> => {
  const llm = u.d.llm
  if (llm === undefined) return []
  const cfg = llm.config()
  const out: Array<LabModel> = []
  for (const id of cfg.selected[kind] ?? []) {
    const s = u.d.catalog?.byId(id)
    out.push({
      ID: id,
      Name: s !== undefined ? CatalogSpec.name(s) : id,
      Active: id === cfg.active[kind],
      EnglishOnly: false,
      Edits: false
    })
  }
  // A stable sort: the active one first.
  return out
    .map((m, i) => [m, i] as const)
    .sort(([a, i], [b, j]) => (a.Active === b.Active ? i - j : a.Active ? -1 : 1))
    .map(([m]) => m)
}

// ---- the page

const SIZES = ["512x512", "768x512", "512x768", "256x256", "1024x1024"]

/** lab draws one tool's page: its results, and its prompt when it can run. */
export const lab = (u: UI, r: Req, w: Res, tab: string) =>
  Effect.gen(function* () {
    const p = u.caller(r)
    const { allowed, hasModel } = yield* toolAvailable(u, r, tab)
    const data: Data = {
      Tab: tab,
      ToolName: STUDIO_NAMES[tab] ?? "",
      Ready: allowed && hasModel,
      Sizes: SIZES,
      CanImage: Auth.can(p, "inference:image"),
      CanSpeech: Auth.can(p, "inference:speech"),
      CanTranscribe: Auth.can(p, "inference:transcription"),
      CanManage: Auth.can(p, "models:manage"),
      CanVideo: Auth.can(p, "inference:video"),
      CanDecide: Auth.can(p, "inference:decision"),
      CanSearch: Auth.can(p, "inference:embeddings")
    }
    const { kept, lost } = splitLost(yield* labRuns(u, r))
    const items: Array<LabItemView> = kept.filter((it) => it.Tool === tab)
    data.Items = items.length === 0 ? undefined : items
    data.Lost = lost.filter((it) => it.Tool === tab).length
    switch (tab) {
      case "image": {
        const models = installedOnly(u, labModels(u, "image"))
        let canEdit = false
        for (const m of models) {
          m.Edits = yield* imageEdits(u, m.ID)
          canEdit = canEdit || m.Edits
        }
        data.Models = nilIfEmpty(models)
        data.CanEdit = canEdit
        data.Looks = IMAGE_LOOKS
        data.Changes = IMAGE_CHANGES
        break
      }
      case "video": {
        const models = readyVideoModels(u)
        data.Models = nilIfEmpty(models)
        if (models.length > 0) data.VideoModel = models[0]
        data.RecentPictures = nilIfEmpty(yield* recentPictures(u, r))
        break
      }
      case "speech": {
        const models = installedOnly(u, labModels(u, "tts"))
        data.Models = nilIfEmpty(models)
        const first = models[0]
        if (first !== undefined) {
          data.Voices = nilIfEmpty(yield* voiceChoices(u, first.ID, ""))
          data.VoiceClones = voiceClones(u, first.ID)
          if (Auth.can(p, "models:manage")) data.VoiceAdd = (yield* voiceData(u, r, undefined)).List
          data.VoiceModel = first.ID
        }
        break
      }
      case "transcribe":
        data.Models = nilIfEmpty(installedOnly(u, sttModels(u)))
        data.Languages = TRANSCRIPT_LANGUAGES
        break
      case "decisions":
        data.Models = nilIfEmpty(installedOnly(u, decisionModels(u)))
        break
      case "search":
        data.Models = nilIfEmpty(yield* searchModels(u))
        break
    }
    yield* u.render(r, w, "lab", data)
  })

/** Go's nil slice: an empty list is no list. */
export const nilIfEmpty = <A>(a: ReadonlyArray<A>): ReadonlyArray<A> | undefined => (a.length === 0 ? undefined : a)

/** labVoiceOptions refreshes the voice list when the speech model changes. */
export const labVoiceOptions = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const model = r.queryGet("model")
    yield* u.render(r, w, "lab", {
      Voices: nilIfEmpty(yield* voiceChoices(u, model, "")),
      VoiceClones: voiceClones(u, model),
      CanManage: Auth.can(u.caller(r), "models:manage")
    })
  })

/** labOutcome answers into the page's result area. */
export const labOutcome = (u: UI, r: Req, w: Res, data: Data) => {
  r.headers.set("HX-Target", "lab-result")
  return u.render(r, w, "lab", data)
}

// ---- Image without runs

/** Go's base64.StdEncoding.DecodeString: strict, undefined when it isn't base64. */
export const decodeBase64 = (s: string): Uint8Array | undefined => {
  if (s.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return undefined
  return new Uint8Array(Buffer.from(s, "base64"))
}

export const labImage = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const { q, msg } = imageForm(r)
    if (msg !== "") return yield* labOutcome(u, r, w, { Error: msg })
    if (yield* startImages(u, r, w, q)) return
    if (q.Source !== "") return yield* labOutcome(u, r, w, { Error: "This LocalBase cannot edit a picture yet." })
    // Without runs: directly, showing the first picture.
    if (q.Seed < 0) q.Seed = randomSeed()
    const res = yield* u.call(r, "POST", "/v1/images/generations", "application/json", imageBody(q))
    const err = apiError(res)
    if (err !== "") return yield* labOutcome(u, r, w, { Error: err })
    const first = firstB64(res.body)
    const img = first === undefined ? undefined : decodeBase64(first)
    if (img === undefined) return yield* labOutcome(u, r, w, { Error: "The image service returned no image." })
    const id = results(u).put(ownerOf(u, r), "image/png", img)
    yield* labOutcome(u, r, w, { Image: "/app/lab/results/" + id })
  })

const firstB64 = (body: Uint8Array): string | undefined => {
  try {
    const v: unknown = JSON.parse(new TextDecoder().decode(body))
    const data = goField(v, "data")
    if (!Array.isArray(data) || data.length === 0) return undefined
    const b = goField(data[0], "b64_json")
    return typeof b === "string" ? b : b === undefined || b === null ? "" : undefined
  } catch {
    return undefined
  }
}

/** A member of a JSON object as Go's json reads a struct field: the exact name, else any case. */
export const goField = (v: unknown, name: string): unknown => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined
  const o = v as Record<string, unknown>
  if (name in o) return o[name]
  const lower = name.toLowerCase()
  for (const k of Object.keys(o)) if (k.toLowerCase() === lower) return o[k]
  return undefined
}

export const goString = (v: unknown, name: string): string => {
  const s = goField(v, name)
  return typeof s === "string" ? s : ""
}

// ---- Transcribe

export const TRANSCRIBE_LIMIT = 25 << 20

export const labTranscribe = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const form = yield* r.multipartForm()
    if (form === undefined) {
      return yield* labOutcome(u, r, w, {
        Error: "This is too long or could not be read. About 13 minutes is the most that fits at a time."
      })
    }
    const file = formFile(form, "file")
    if (file === undefined) return yield* labOutcome(u, r, w, { Error: "Choose or record audio first." })
    const value = (name: string) => r.multipartValue(form, name)
    const audio = file.file
    const fields: Array<MultipartField> = [{ name: "file", filename: file.filename, value: audio }]
    const model = value("model").trim()
    if (model !== "") fields.push({ name: "model", value: model })
    // Whatever the person chose, else detect: with no language the runtime takes speech as English.
    // It stays safe on English-only models.
    let language = value("language").trim()
    if (language === "") language = "auto"
    fields.push({ name: "language", value: language })
    // verbose_json: the times of each stretch, where the model gives them.
    fields.push({ name: "response_format", value: "verbose_json" })
    const { body, ctype } = multipartBody(fields)
    const translated = value("translate") === "on"
    const path = translated ? "/v1/audio/translations" : "/v1/audio/transcriptions"
    const owner = ownerOf(u, r)
    const remember = (id: string) =>
      notesOf(u).setTranscript(owner, id, results(u).put(owner, "audio/wav", audio), translated)
    if (yield* labStart(u, r, w, path, ctype, transcriptCaption(file.filename), body, remember)) return
    const res = yield* u.call(r, "POST", path, ctype, body)
    const err = apiError(res)
    if (err !== "") return yield* labOutcome(u, r, w, { Error: err })
    let text = ""
    try {
      text = goString(JSON.parse(new TextDecoder().decode(res.body)), "text")
    } catch {
      text = ""
    }
    yield* labOutcome(u, r, w, { Transcript: text })
  })

/** A field of a multipart body the UI writes. */
export interface MultipartField {
  readonly name: string
  readonly value: string | Uint8Array
  readonly filename?: string
  readonly ctype?: string
}

export const labResult = (u: UI, r: Req, w: Res) => {
  const res = results(u).get(ownerOf(u, r), r.pathValue("id"))
  if (res === undefined) {
    notFound(w)
    return Effect.void
  }
  w.headers.set("Content-Type", res.ctype)
  w.headers.set("Cache-Control", "private, no-store")
  serveContent(r, w, res.body, res.at)
  return Effect.void
}
