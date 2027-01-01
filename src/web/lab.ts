// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Studio's tools. Each form posts to a handler that calls the API as the signed-in person, so the
 * page gets exactly the API's validation and errors. Generated media is kept briefly, bound to its
 * owner, so the page can play or show it from 'self'.
 */
import { randomBytes } from "node:crypto"
import { join } from "node:path"
import { Effect, Result } from "effect"
import * as Auth from "../auth/auth.ts"
import * as CatalogSpec from "../catalog/spec.ts"
import { capabilitiesFor, has } from "../runtime/capabilities.ts"
import { isDefault } from "../store/config.ts"
import { apiErrorMessage } from "./api.ts"
import type { Data, UI } from "./core.ts"
import { words } from "./funcs.ts"
import { type Req, type Res, formFile, httpError, multipartValue, notFound, serveContent } from "./http.ts"
import { field, parseJSON, str } from "./json.ts"
import {
  IMAGE_CHANGES,
  IMAGE_LOOKS,
  avoids,
  imageForm,
  imageBody,
  makesLarge,
  randomSeed,
  startImages
} from "./labimage.ts"
import { type LabItemView, keptResult, labRuns, labStart, notesOf, splitLost } from "./labruns.ts"
import { voiceChoices, voiceClones } from "./labspeech.ts"
import {
  CANTONESE,
  TRANSCRIPT_LANGUAGES,
  type TranscriptRequest,
  knowsCantonese,
  noSpeech,
  sttModels,
  transcriptCaption
} from "./labtranscript.ts"
import { readyVideoModels, recentPictures } from "./labvideo.ts"
import { retiredSpeechModel } from "./models.ts"
import { multipartBody } from "./multipart.ts"
import { searchModels } from "./search.ts"
import { STUDIO_NAMES, decisionModels, installedOnly, toolAvailable } from "./studio.ts"
import { voiceData } from "./voices.ts"

// ---- the result store

export interface LabResult {
  readonly owner: string
  readonly ctype: string
  readonly body: Uint8Array
  /** When it was kept, in ms. */
  readonly at: number
  /** Whether it can be fetched again now, from what made it. Absent for what is only here. */
  readonly again?: (() => boolean) | undefined
}

/** Each person's results, in batches of up to four. */
export const RESULT_LIMIT = 48
export const RESULT_TTL = 30 * 60 * 1000
/** Every result body held in memory, on a computer that is also running the models. */
export const RESULT_BYTES = 256 << 20
/** One person's share. When everyone's together are over RESULT_BYTES, whoever holds the most loses their oldest. */
export const RESULT_BYTES_EACH = 128 << 20

/** The results, bounded by age, by count and bytes for each person, and by bytes in all. Each is bound to its owner. */
export class ResultStore {
  readonly items = new Map<string, LabResult>()
  /** Oldest first. */
  order: Array<string> = []
  bytes = 0
  readonly each = new Map<string, { readonly count: number; readonly bytes: number }>()

  put(owner: string, ctype: string, body: Uint8Array, again?: () => boolean): string {
    const id = randomBytes(16).toString("hex")
    this.putAs(id, owner, ctype, body, again)
    return id
  }

  /**
   * Keeps body under id. Expired results go first, then the person's own until they are within their share. While
   * the whole store is over its bytes, whoever holds the most loses theirs, so nobody can push out the results of
   * someone who has fewer. What can be fetched again goes before the rest, each oldest first, and never pushes
   * out what can't.
   */
  putAs(id: string, owner: string, ctype: string, body: Uint8Array, again?: () => boolean): void {
    this.drop(id)
    const now = Date.now()
    for (const k of [...this.order]) {
      const it = this.items.get(k)
      if (it !== undefined && now - it.at > RESULT_TTL) this.drop(k)
    }
    this.items.set(id, { owner, ctype, body, at: now, again })
    this.order.push(id)
    this.count(owner, 1, body.length)
    for (let own = this.each.get(owner); own !== undefined; own = this.each.get(owner)) {
      if (own.count <= RESULT_LIMIT && own.bytes <= RESULT_BYTES_EACH) break
      this.dropOne(owner, id)
    }
    while (this.bytes > RESULT_BYTES) {
      const [most] = [...this.each].reduce((a, b) => (b[1].bytes > a[1].bytes ? b : a))
      this.dropOne(most, id)
    }
  }

  private count(owner: string, results: number, bytes: number): void {
    const was = this.each.get(owner) ?? { count: 0, bytes: 0 }
    const now = { count: was.count + results, bytes: was.bytes + bytes }
    if (now.count > 0) this.each.set(owner, now)
    else this.each.delete(owner)
    this.bytes += bytes
  }

  /** Makes room for a new result by dropping one of owner's, or the new one itself. */
  private dropOne(owner: string, added: string): void {
    const again = (id: string) => this.items.get(id)?.again?.() === true
    const theirs = this.order.filter((id) => this.items.get(id)?.owner === owner)
    this.drop(theirs.find(again) ?? (again(added) ? added : (theirs[0] ?? "")))
  }

  forget(owner: string, id: string): void {
    if (this.items.get(id)?.owner === owner) this.drop(id)
  }

  drop(id: string): void {
    const r = this.items.get(id)
    if (r === undefined) return
    this.items.delete(id)
    this.order = this.order.filter((k) => k !== id)
    this.count(r.owner, -1, -r.body.length)
  }

  get(owner: string, id: string): LabResult | undefined {
    const r = this.items.get(id)
    if (r === undefined || r.owner !== owner || Date.now() - r.at > RESULT_TTL) return undefined
    return r
  }
}

export const results = (u: UI): ResultStore => u.keep("lab.results", () => new ResultStore())

export const ownerOf = (u: UI, r: Req): string => Auth.ownerId(u.caller(r))

// ---- models and voices

/** A model a tool offers. */
export interface LabModel {
  readonly ID: string
  readonly Name: string
  readonly Active: boolean
  /** A transcription model that hears English only. */
  EnglishOnly: boolean
  /** A transcription model that can put speech into English. */
  Translates?: boolean
  /** A transcription model that knows Cantonese. */
  Cantonese?: boolean
  /** A picture model that can start from a picture. */
  Edits: boolean
  /** A picture model that words to avoid change anything for. */
  Avoids?: boolean
  /** A picture model that makes the large resolution. */
  Large?: boolean
}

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
      Active: isDefault(cfg, kind, id),
      EnglishOnly: false,
      Edits: false
    })
  }
  return out.sort((a, b) => Number(b.Active) - Number(a.Active))
}

/** Says whether a model can do something, by the same answer the API goes by. */
export const modelCan = Effect.fnUntraced(function* (u: UI, id: string, capability: string) {
  const s = u.d.catalog?.byId(id)
  if (s === undefined) return false
  const res = yield* Effect.result(capabilitiesFor(u.d.store, u.d.catalog, s, join(u.rootDir, "models", s.kind)))
  return Result.isSuccess(res) && has(res.success, capability)
})

// ---- the page

export const lab = Effect.fnUntraced(function* (u: UI, r: Req, w: Res, tab: string) {
  const p = u.caller(r)
  const { allowed, hasModel } = yield* toolAvailable(u, r, tab)
  const data: Data = {
    Tab: tab,
    ToolName: STUDIO_NAMES[tab] ?? "",
    Ready: allowed && hasModel,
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
  data.Items = items
  // A model's own page opens the tool with that model chosen.
  const asked = r.queryGet("model")
  const chosenFirst = <M extends LabModel>(models: ReadonlyArray<M>): Array<M> =>
    [...models].sort((a, b) => Number(b.ID === asked) - Number(a.ID === asked))
  data.Lost = lost.filter((it) => it.Tool === tab).length
  switch (tab) {
    case "image": {
      const models = chosenFirst(installedOnly(u, labModels(u, "image")))
      let canEdit = false
      for (const m of models) {
        m.Edits = yield* modelCan(u, m.ID, "image-to-image")
        canEdit = canEdit || m.Edits
        m.Large = makesLarge(u.d.catalog?.byId(m.ID))
        m.Avoids = avoids(u.d.catalog?.byId(m.ID)?.imageRuntime?.generation.cfgScale)
      }
      data.Models = models
      data.CanEdit = canEdit
      data.Looks = IMAGE_LOOKS
      data.Changes = IMAGE_CHANGES
      break
    }
    case "video": {
      const models = chosenFirst(readyVideoModels(u))
      const asked = r.queryGet("picture")
      if (asked !== "" && models.length > 0) {
        const able = models.findIndex((m) => m.Image)
        if (able < 0) data.Notice = "No video model here can start from a picture."
        else {
          const kept = yield* keptResult(u, r, asked)
          if (kept === "later") data.Notice = "That picture couldn’t be loaded. Reload to try again."
          else if (kept === "gone" || kept.ctype !== "image/png") {
            data.Notice = "That picture is no longer here. Choose another, or describe the video."
          } else {
            data.StartFrom = "/app/lab/results/" + asked
            models.unshift(...models.splice(able, 1))
          }
        }
      }
      data.Models = models
      if (models.length > 0) data.VideoModel = models[0]
      data.RecentPictures = yield* recentPictures(u, r)
      break
    }
    case "speech": {
      const models = chosenFirst(installedOnly(u, labModels(u, "tts")))
      // A voice asked for by id comes chosen, with a model that can speak in it.
      const asked = r.queryGet("voice")
      if (asked !== "") {
        const able = models.findIndex((m) => voiceClones(u, m.ID))
        if (able > 0) models.unshift(...models.splice(able, 1))
        else if (able < 0 && models.length > 0) data.Notice = "No speech model here can use your own voices."
      }
      data.Models = models
      const first = models[0]
      if (first !== undefined) {
        const voices = yield* voiceChoices(u, first.ID, asked)
        data.Voices = voices
        if (asked !== "" && data.Notice === undefined && !voices.some((v) => v.ID === asked)) {
          data.Notice = "That voice is no longer here. Choose another."
        }
        data.VoiceClones = voiceClones(u, first.ID)
        if (Auth.can(p, "models:manage")) data.VoiceAdd = (yield* voiceData(u, r, undefined)).List
        data.VoiceModel = first.ID
      }
      break
    }
    case "transcribe":
      data.Models = chosenFirst(yield* sttModels(u))
      if (data.CanManage) data.RetiredModel = retiredSpeechModel(u)
      data.Languages = TRANSCRIPT_LANGUAGES
      break
    case "decisions":
      data.Models = chosenFirst(installedOnly(u, decisionModels(u)))
      break
    case "search":
      data.Models = chosenFirst(yield* searchModels(u))
      break
  }
  yield* u.render(r, w, "lab", data)
})

export const labVoiceOptions = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const model = r.queryGet("model")
  yield* u.render(r, w, "lab", {
    Voices: yield* voiceChoices(u, model, ""),
    VoiceClones: voiceClones(u, model),
    CanManage: Auth.can(u.caller(r), "models:manage")
  })
})

export const labOutcome = (u: UI, r: Req, w: Res, data: Data) => {
  return u.render(r, w, "lab", data, "lab-result")
}

// ---- Image without runs

/** Strict base64: undefined when it isn't. */
export const decodeBase64 = (s: string): Uint8Array | undefined => {
  if (s.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return undefined
  return new Uint8Array(Buffer.from(s, "base64"))
}

export const labImage = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const { q, msg } = imageForm(u, r)
  if (msg !== "") return yield* labOutcome(u, r, w, { Error: msg })
  if (yield* startImages(u, r, w, q)) return
  if (q.Source !== "") return yield* labOutcome(u, r, w, { Error: "This LocalBase cannot edit a picture yet." })
  // Without runs: directly, showing the first picture.
  if (q.Seed < 0) q.Seed = randomSeed()
  const res = yield* u.call(r, "POST", "/v1/images/generations", "application/json", imageBody(q))
  const err = apiErrorMessage(res)
  if (err !== "") return yield* labOutcome(u, r, w, { Error: err })
  const first = firstB64(res.body)
  const img = first === undefined ? undefined : decodeBase64(first)
  if (img === undefined) return yield* labOutcome(u, r, w, { Error: "The image service returned no image." })
  const id = results(u).put(ownerOf(u, r), "image/png", img)
  yield* labOutcome(u, r, w, { Image: "/app/lab/results/" + id })
})

const firstB64 = (body: Uint8Array): string | undefined => {
  const data = field(parseJSON(body), "data")
  return Array.isArray(data) && data.length > 0 ? str(field(data[0], "b64_json")) : undefined
}

// ---- Transcribe

/** The model hears about 220 tokens of these; longer ones would push each other out. */
const WORDS_LIMIT = 500

export const labTranscribe = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const form = yield* r.multipartForm()
  if (form === undefined) {
    return yield* labOutcome(u, r, w, {
      Error: "This is too long or could not be read. About 13 minutes is the most that fits at a time."
    })
  }
  const file = formFile(form, "file")
  if (file === undefined) return yield* labOutcome(u, r, w, { Error: "Choose or record audio first." })
  const value = (name: string) => multipartValue(form, name).trim()
  const q: TranscriptRequest = {
    File: file.filename,
    Model: value("model"),
    Language: value("language"),
    Translate: value("translate") === "on",
    Words: words(value("prompt")).join(" ").slice(0, WORDS_LIMIT)
  }
  if (q.Language === CANTONESE && !knowsCantonese(q.Model)) {
    return yield* labOutcome(u, r, w, { Error: "This model doesn’t know Cantonese. Choose another language." })
  }
  if (q.Translate && q.Model !== "" && !(yield* modelCan(u, q.Model, "translation"))) {
    return yield* labOutcome(u, r, w, { Error: "This model can’t translate. Choose one that can." })
  }
  yield* startTranscript(u, r, w, q, file.file)
})

/** Transcribes a run's recording again, asked for the same way. */
export const labTranscribeAgain = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const owner = ownerOf(u, r)
  const d = notesOf(u).get(owner, r.pathValue("id"))?.data
  const kept = d === undefined ? undefined : results(u).get(owner, d.source)
  if (d?.transcript === undefined || kept === undefined) {
    return yield* labOutcome(u, r, w, { Error: "This recording is no longer here. Choose it again." })
  }
  yield* startTranscript(u, r, w, d.transcript, kept.body, d.source)
})

/** `source` is the result that already holds the audio. */
const startTranscript = Effect.fnUntraced(function* (
  u: UI,
  r: Req,
  w: Res,
  q: TranscriptRequest,
  audio: Uint8Array,
  source?: string
) {
  const fields: Array<MultipartField> = [{ name: "file", filename: q.File, value: audio }]
  if (q.Model !== "") fields.push({ name: "model", value: q.Model })
  // Whatever the person chose, else detect: with no language the runtime takes speech as English.
  // It stays safe on English-only models.
  fields.push({ name: "language", value: q.Language === "" ? "auto" : q.Language })
  if (q.Words !== "") fields.push({ name: "prompt", value: q.Words })
  // verbose_json: the times of each stretch, where the model gives them.
  fields.push({ name: "response_format", value: "verbose_json" })
  const { body, ctype } = multipartBody(fields)
  const path = q.Translate ? "/v1/audio/translations" : "/v1/audio/transcriptions"
  const owner = ownerOf(u, r)
  const remember = (id: string) => {
    // Kept again under the same id, its time starts over with the new run.
    if (source !== undefined) results(u).putAs(source, owner, "audio/wav", audio)
    notesOf(u).setTranscript(owner, id, source ?? results(u).put(owner, "audio/wav", audio), q)
  }
  if (yield* labStart(u, r, w, path, ctype, transcriptCaption(q.File), body, remember)) return
  const res = yield* u.call(r, "POST", path, ctype, body)
  const err = apiErrorMessage(res)
  if (err !== "") return yield* labOutcome(u, r, w, { Error: err })
  const text = str(field(parseJSON(res.body), "text"))
  yield* labOutcome(u, r, w, text === "" ? { Notice: noSpeech(transcriptCaption(q.File)) } : { Transcript: text })
})

export interface MultipartField {
  readonly name: string
  readonly value: string | Uint8Array
  readonly filename?: string
  readonly ctype?: string
}

export const labResult = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const res = yield* keptResult(u, r, r.pathValue("id"))
  if (res === "gone") return notFound(w)
  if (res === "later") return httpError(w, "This couldn’t be loaded. Try again.", 503)
  w.headers.set("Content-Type", res.ctype)
  w.headers.set("Cache-Control", "private, no-store")
  serveContent(r, w, res.body, res.at)
})
