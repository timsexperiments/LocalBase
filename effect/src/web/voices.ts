// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * My voices: custom speech voice profiles through /_localbase/voices, called
 * in-process as the signed-in person, so the API's permissions, consent rule and audio checks apply
 * unchanged.
 */
import { Effect } from "effect"
import { apiErrorMessage } from "./api.ts"
import type { Data, UI } from "./core.ts"
import { type Req, type Res, httpError } from "./http.ts"
import { encodeJSON, field, num, parseJSON, records, str } from "./json.ts"
import { isObject } from "../shared/guards.ts"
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

/** The voice list. */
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
  Data: [],
  CanManage: false,
  Limits: { MinSeconds: 0, MaxSeconds: 0, MaxUploadBytes: 0, MaxVoices: 0 },
  ConsentStatement: ""
}

const voiceView = (v: unknown): VoiceView => ({
  ID: str(field(v, "id")),
  Name: str(field(v, "name")),
  DurationMs: num(field(v, "durationMs")),
  SizeBytes: num(field(v, "sizeBytes")),
  SHA256: str(field(v, "sha256")),
  CreatedAt: str(field(v, "createdAt"))
})

/** The API's voice list; undefined when the answer isn't one. */
const decodeVoiceList = (body: Uint8Array): VoiceList | undefined => {
  const v = parseJSON(body)
  if (!isObject(v)) return undefined
  return {
    Data: records(v.data).map(voiceView),
    CanManage: v.canManage === true,
    Limits: {
      MinSeconds: num(field(v.limits, "minSeconds")),
      MaxSeconds: num(field(v.limits, "maxSeconds")),
      MaxUploadBytes: num(field(v.limits, "maxUploadBytes")),
      MaxVoices: num(field(v.limits, "maxVoices"))
    },
    ConsentStatement: str(v.consentStatement)
  }
}

export const voiceData = Effect.fn("web.voiceData")(function* (u: UI, r: Req, extra: Data | undefined) {
  const data: Data = {}
  const res = yield* u.call(r, "GET", "/_localbase/voices", "", undefined)
  let list = EMPTY_LIST
  const msg = apiErrorMessage(res)
  if (msg !== "") data.Error = msg
  else {
    const got = decodeVoiceList(res.body)
    if (got === undefined) data.Error = "The voice list could not be read."
    else list = got
  }
  data.List = list
  return { ...data, ...extra }
})

export const voicesPage = (u: UI, r: Req, w: Res) =>
  Effect.flatMap(voiceData(u, r, undefined), (data) => u.render(r, w, "voices", data))

const voicesFragment = (u: UI, r: Req, w: Res, extra: Data) => {
  return Effect.flatMap(voiceData(u, r, extra), (data) => u.render(r, w, "voices", data, "voice-list"))
}

export const voiceCreate = Effect.fn("web.voiceCreate")(function* (u: UI, r: Req, w: Res) {
  const body = yield* r.body(r.bodyLimit)
  if (body === undefined) {
    return yield* voicesFragment(u, r, w, { Notice: "The recording is too large.", Failed: true })
  }
  const res = yield* u.call(r, "POST", "/_localbase/voices", r.header("Content-Type"), body)
  const model = r.queryGet("speech")
  const msg = apiErrorMessage(res)
  if (msg !== "") {
    if (model !== "") {
      return yield* u.fragment(w, "lab", "lab-voices", {
        Voices: yield* voiceChoices(u, model, ""),
        VoiceClones: voiceClones(u, model),
        CanManage: true,
        VoiceError: msg
      })
    }
    return yield* voicesFragment(u, r, w, { Notice: msg, Failed: true })
  }
  const v = voiceView(parseJSON(res.body))
  if (model !== "") {
    // Added from the Speech studio: the new voice is chosen there.
    return yield* u.fragment(w, "lab", "lab-voices", {
      Voices: yield* voiceChoices(u, model, v.ID),
      VoiceClones: voiceClones(u, model),
      CanManage: true
    })
  }
  yield* voicesFragment(u, r, w, { Notice: "Added " + v.Name + "." })
})

export const voiceRename = Effect.fn("web.voiceRename")(function* (u: UI, r: Req, w: Res) {
  const body = encodeJSON({ name: r.postFormValue("name") })
  const res = yield* u.call(
    r,
    "PATCH",
    "/_localbase/voices/" + encodeURIComponent(r.pathValue("id")),
    "application/json",
    body
  )
  const msg = apiErrorMessage(res)
  if (msg !== "") return yield* voicesFragment(u, r, w, { Notice: msg, Failed: true })
  yield* voicesFragment(u, r, w, { Notice: "Renamed." })
})

export const voiceDelete = Effect.fn("web.voiceDelete")(function* (u: UI, r: Req, w: Res) {
  const res = yield* u.call(r, "DELETE", "/_localbase/voices/" + encodeURIComponent(r.pathValue("id")), "", undefined)
  const msg = apiErrorMessage(res)
  if (msg !== "") return yield* voicesFragment(u, r, w, { Notice: msg, Failed: true })
  yield* voicesFragment(u, r, w, { Notice: "Deleted the voice and its recording." })
})

/** voiceAudio replays a stored reference (managers only, as the API rules). */
export const voiceAudio = Effect.fn("web.voiceAudio")(function* (u: UI, r: Req, w: Res) {
  const res = yield* u.call(
    r,
    "GET",
    "/_localbase/voices/" + encodeURIComponent(r.pathValue("id")) + "/audio",
    "",
    undefined
  )
  if (res.status !== 200) {
    httpError(w, apiErrorMessage(res), res.status)
    return
  }
  w.headers.set("Content-Type", "audio/wav")
  w.headers.set("Content-Length", String(res.body.length))
  w.headers.set("Cache-Control", "private, no-store")
  w.write(res.body)
})
