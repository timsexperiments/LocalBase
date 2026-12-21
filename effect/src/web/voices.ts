// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * My voices (voicespage.go): custom speech voice profiles through /_localbase/voices, called
 * in-process as the signed-in person, so the API's permissions, consent rule and audio checks apply
 * unchanged.
 */
import { Effect } from "effect"
import { type Data, type UI, apiError, goJSON, parseJSON } from "./core.ts"
import { type Req, type Res, httpError, pathEscape } from "./http.ts"
import { goField } from "./lab.ts"
import { voiceChoices, voiceClones } from "./labspeech.ts"

/** A voice as the page reads it. */
export interface VoiceView {
  readonly ID: string
  readonly Name: string
  readonly DurationMs: number
  readonly SizeBytes: number
  readonly SHA256: string
  readonly CreatedAt: string
}

/** The voice list, with Go's field names. */
export interface VoiceList {
  readonly Data: ReadonlyArray<VoiceView> | undefined
  readonly CanManage: boolean
  readonly Limits: {
    readonly MinSeconds: number
    readonly MaxSeconds: number
    readonly MaxUploadBytes: number
    readonly MaxVoices: number
  }
  readonly ConsentStatement: string
}

const EMPTY_LIST: VoiceList = {
  Data: undefined,
  CanManage: false,
  Limits: { MinSeconds: 0, MaxSeconds: 0, MaxUploadBytes: 0, MaxVoices: 0 },
  ConsentStatement: ""
}

/**
 * Fields read as json.Unmarshal fills Go struct fields: a value of the wrong type leaves its field
 * empty and clears ok (Go's UnmarshalTypeError), and decoding goes on.
 */
class GoFields {
  ok = true
  /** A JSON object to read fields from, or undefined for null or a value of another type. */
  object(x: unknown): unknown {
    if (x === undefined || x === null) return undefined
    if (typeof x === "object" && !Array.isArray(x)) return x
    this.ok = false
    return undefined
  }
  str(v: unknown, name: string): string {
    const x = goField(v, name)
    if (typeof x === "string") return x
    if (x !== undefined && x !== null) this.ok = false
    return ""
  }
  int(v: unknown, name: string): number {
    const x = goField(v, name)
    if (typeof x === "number" && Number.isInteger(x)) return x
    if (x !== undefined && x !== null) this.ok = false
    return 0
  }
  bool(v: unknown, name: string): boolean {
    const x = goField(v, name)
    if (typeof x === "boolean") return x
    if (x !== undefined && x !== null) this.ok = false
    return false
  }
  voice(x: unknown): VoiceView {
    const v = this.object(x)
    // Consent isn't shown, but json.Unmarshal still checks its fields' types.
    const consent = this.object(goField(v, "consent"))
    this.str(consent, "statement")
    this.str(consent, "attestedAt")
    this.str(v, "createdBy")
    return {
      ID: this.str(v, "id"),
      Name: this.str(v, "name"),
      DurationMs: this.int(v, "durationMs"),
      SizeBytes: this.int(v, "sizeBytes"),
      SHA256: this.str(v, "sha256"),
      CreatedAt: this.str(v, "createdAt")
    }
  }
}

/** A voice as json.Unmarshal fills one, ignoring type errors (Go discards that error). */
const voiceView = (v: unknown): VoiceView => new GoFields().voice(v)

/**
 * decodeVoiceList reads the API's list as json.Unmarshal fills a voiceList: ok is false where Go's
 * returns an error. As in Go, a body that isn't JSON fills nothing, while a value of the wrong type
 * leaves its own field empty and the rest of the list is still read.
 */
export const decodeVoiceList = (body: Uint8Array): { readonly list: VoiceList; readonly ok: boolean } => {
  const p = parseJSON(body)
  if (!p.ok) return { list: EMPTY_LIST, ok: false }
  const g = new GoFields()
  const v = g.object(p.value)
  let data: Array<VoiceView> | undefined
  const rawData = goField(v, "data")
  if (Array.isArray(rawData)) data = rawData.map((x) => g.voice(x))
  else if (rawData !== undefined && rawData !== null) g.ok = false
  const limits = g.object(goField(v, "limits"))
  const list: VoiceList = {
    Data: data !== undefined && data.length > 0 ? data : undefined,
    CanManage: g.bool(v, "canManage"),
    Limits: {
      MinSeconds: g.int(limits, "minSeconds"),
      MaxSeconds: g.int(limits, "maxSeconds"),
      MaxUploadBytes: g.int(limits, "maxUploadBytes"),
      MaxVoices: g.int(limits, "maxVoices")
    },
    ConsentStatement: g.str(v, "consentStatement")
  }
  return { list, ok: g.ok }
}

export const voiceData = (u: UI, r: Req, extra: Data | undefined) =>
  Effect.gen(function* () {
    const data: Data = {}
    const res = yield* u.call(r, "GET", "/_localbase/voices", "", undefined)
    let list = EMPTY_LIST
    const msg = apiError(res)
    if (msg !== "") data.Error = msg
    else {
      // What json.Unmarshal filled in is shown even when it failed part way, as in Go.
      const got = decodeVoiceList(res.body)
      if (!got.ok) data.Error = "The voice list could not be read."
      list = got.list
    }
    data.List = list
    return { ...data, ...extra }
  })

export const voicesPage = (u: UI, r: Req, w: Res) =>
  Effect.flatMap(voiceData(u, r, undefined), (data) => u.render(r, w, "voices", data))

const voicesFragment = (u: UI, r: Req, w: Res, extra: Data) => {
  r.headers.set("HX-Target", "voice-list")
  return Effect.flatMap(voiceData(u, r, extra), (data) => u.render(r, w, "voices", data))
}

export const voiceCreate = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const body = yield* r.body(r.bodyLimit)
    if (body === undefined) {
      return yield* voicesFragment(u, r, w, { Notice: "The recording is too large.", Failed: true })
    }
    const res = yield* u.call(r, "POST", "/_localbase/voices", r.header("Content-Type"), body)
    const model = r.queryGet("speech")
    const msg = apiError(res)
    if (msg !== "") {
      if (model !== "") {
        return yield* u.fragment(r, w, "lab", "lab-voices", {
          Voices: yield* voiceChoices(u, model, ""),
          VoiceClones: voiceClones(u, model),
          CanManage: true,
          VoiceError: msg
        })
      }
      return yield* voicesFragment(u, r, w, { Notice: msg, Failed: true })
    }
    const p = parseJSON(res.body)
    const v = voiceView(p.ok ? p.value : undefined)
    if (model !== "") {
      // Added from the Speech studio: the new voice is chosen there.
      return yield* u.fragment(r, w, "lab", "lab-voices", {
        Voices: yield* voiceChoices(u, model, v.ID),
        VoiceClones: voiceClones(u, model),
        CanManage: true
      })
    }
    yield* voicesFragment(u, r, w, { Notice: "Added " + v.Name + "." })
  })

export const voiceRename = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const body = new TextEncoder().encode(goJSON({ name: r.postFormValue("name") }))
    const res = yield* u.call(
      r,
      "PATCH",
      "/_localbase/voices/" + pathEscape(r.pathValue("id")),
      "application/json",
      body
    )
    const msg = apiError(res)
    if (msg !== "") return yield* voicesFragment(u, r, w, { Notice: msg, Failed: true })
    yield* voicesFragment(u, r, w, { Notice: "Renamed." })
  })

export const voiceDelete = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const res = yield* u.call(r, "DELETE", "/_localbase/voices/" + pathEscape(r.pathValue("id")), "", undefined)
    const msg = apiError(res)
    if (msg !== "") return yield* voicesFragment(u, r, w, { Notice: msg, Failed: true })
    yield* voicesFragment(u, r, w, { Notice: "Deleted the voice and its recording." })
  })

/** voiceAudio replays a stored reference (managers only, as the API rules). */
export const voiceAudio = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const res = yield* u.call(r, "GET", "/_localbase/voices/" + pathEscape(r.pathValue("id")) + "/audio", "", undefined)
    if (res.status !== 200) {
      httpError(w, apiError(res), res.status)
      return
    }
    w.headers.set("Content-Type", "audio/wav")
    w.headers.set("Content-Length", String(res.body.length))
    w.headers.set("Cache-Control", "private, no-store")
    w.write(res.body)
  })
