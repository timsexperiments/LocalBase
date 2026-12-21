// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Video studio (labvideo.go, DESIGN §22.18): text to video, or a picture to animate for
 * image-to-video models, at each model's fixed profile. A job runs on the API (/v1/videos) as the
 * signed-in person. The API has no job list, so the page keeps a note per job and rebuilds the tray
 * from them; a job the API has forgotten leaves the tray.
 */
import { Effect } from "effect"
import * as Auth from "../auth/auth.ts"
import { type APIResult, type UI, apiError, goJSON, parseJSON } from "./core.ts"
import { type Req, type Res, formFile, notFound, pathEscape, serveContent } from "./http.ts"
import { type LabModel, goField, labModels, labOutcome, nilIfEmpty, ownerOf, results } from "./lab.ts"
import { type LabItemView, type LabNote, type LabPicture, agoText, itemView, labRuns, notesOf } from "./labruns.ts"
import { speechItems } from "./labspeech.ts"
import { installedOnly } from "./studio.ts"

/** The API's multipart limit. */
export const VIDEO_FORM_LIMIT = 9 << 20

/** A selected video model the Lab can run, with its profile. */
export interface VideoLabModel extends LabModel {
  readonly Width: number
  readonly Height: number
  readonly Frames: number
  readonly FPS: number
  /** image-to-video: accepts a starting picture. */
  readonly Image: boolean
  /** ms */
  readonly Deadline: number
  /** The fixed profile in words. */
  readonly Length: () => string
  /** The same length, short, for a place with little room. */
  readonly Seconds: () => string
  readonly Shape: () => string
  readonly Limit: () => string
}

const roundedSeconds = (frames: number, fps: number) => Math.round(frames / fps)

export const videoLabModel = (
  m: LabModel,
  p: { Width: number; Height: number; Frames: number; FPS: number; Image: boolean; Deadline: number }
): VideoLabModel => ({
  ...m,
  ...p,
  Length: () => {
    if (p.FPS <= 0) return ""
    const s = roundedSeconds(p.Frames, p.FPS)
    return s === 1 ? "About 1 second" : `About ${s} seconds`
  },
  Seconds: () => (p.FPS <= 0 ? "" : `${roundedSeconds(p.Frames, p.FPS)} s`),
  Shape: () => (p.Width > p.Height ? "wide" : p.Height > p.Width ? "tall" : "square"),
  Limit: () => {
    const minutes = Math.trunc(p.Deadline / 60_000)
    if (minutes <= 0) return "a few minutes"
    return minutes === 1 ? "a minute" : `${minutes} minutes`
  }
})

/** elapsedText is how long a job has been going, in words. It promises nothing about what is left. */
export const elapsedText = (ms: number): string => {
  const minutes = Math.trunc(ms / 60_000)
  if (minutes < 1) return "Under a minute so far"
  return minutes === 1 ? "1 minute so far" : `${minutes} minutes so far`
}

/** What a job was asked for, to show and to try again. */
export interface VideoRequest {
  readonly Model: string
  readonly Negative: string
  /** A result id: the prepared starting picture. */
  readonly Picture: string
}

/** videoModels are the selected text- or image-to-video models (speech to video is not offered). */
export const videoModels = (u: UI): Array<VideoLabModel> => {
  const out: Array<VideoLabModel> = []
  for (const m of labModels(u, "video")) {
    const rt = u.d.catalog?.byId(m.ID)?.videoRuntime
    if (rt === undefined || rt.mode === "s2v") continue
    const q = rt.qualification
    out.push(
      videoLabModel(m, {
        Width: q.maxWidth,
        Height: q.maxHeight,
        Frames: q.maxFrames,
        FPS: q.fps,
        Image: rt.mode === "ti2v",
        Deadline: q.jobDeadlineMs
      })
    )
  }
  return out
}

/** readyVideoModels are the ones on disk, so the page and the landing agree. */
export const readyVideoModels = (u: UI): Array<VideoLabModel> =>
  videoModels(u).filter((m) => installedOnly(u, [m]).length > 0)

export const videoModel = (u: UI, id: string): VideoLabModel | undefined => videoModels(u).find((m) => m.ID === id)

/** recentPictures are the person's latest generated pictures, to start a video from. */
export const recentPictures = (u: UI, r: Req) =>
  Effect.map(labRuns(u, r), (items) => {
    const out: Array<LabPicture> = []
    for (const it of items) for (const p of it.Pictures ?? []) if (out.length < 6) out.push(p)
    return out
  })

/** labVideoOptions refreshes the profile and picture input on a model change. */
export const labVideoOptions = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    yield* u.render(r, w, "lab", {
      VideoModel: videoModel(u, r.queryGet("model")),
      RecentPictures: nilIfEmpty(yield* recentPictures(u, r))
    })
  })

/** labVideo starts a job. */
export const labVideo = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const form = yield* r.multipartForm()
    if (form === undefined) {
      return yield* labOutcome(u, r, w, { Error: "The picture is too large or could not be read." })
    }
    const value = (name: string) => r.multipartValue(form, name)
    let pictureId = ""
    const file = formFile(form, "input_reference")
    const picture = file?.file
    if (picture !== undefined && picture.length > 0) pictureId = results(u).put(ownerOf(u, r), "image/png", picture)
    const q: VideoRequest = { Model: value("model"), Negative: value("negative_prompt").trim(), Picture: pictureId }
    yield* startVideo(u, r, w, value("prompt"), q, picture)
  })

/** A job as the tray reads it. */
export interface VideoJobView {
  readonly ID: string
  readonly Status: string
  /** s since the epoch */
  readonly CreatedAt: number
  readonly Error: { readonly Code: string; readonly Message: string } | undefined
  readonly Reason: string
}

/** decodeJob reads a job; undefined when Go's json would fail or it has no id. */
export const decodeJob = (res: APIResult): VideoJobView | undefined => {
  const p = parseJSON(res.body)
  if (!p.ok || typeof p.value !== "object" || p.value === null || Array.isArray(p.value)) return undefined
  const v = p.value
  const s = (name: string) => {
    const x = goField(v, name)
    return x === undefined || x === null ? "" : typeof x === "string" ? x : undefined
  }
  const id = s("id")
  const status = s("status")
  const reason = s("cancellation_reason")
  const c = goField(v, "created_at")
  if (id === undefined || status === undefined || reason === undefined) return undefined
  if (c !== undefined && c !== null && (typeof c !== "number" || !Number.isInteger(c))) return undefined
  const e = goField(v, "error")
  let error: VideoJobView["Error"]
  if (typeof e === "object" && e !== null && !Array.isArray(e)) {
    const code = goField(e, "code")
    const message = goField(e, "message")
    error = { Code: typeof code === "string" ? code : "", Message: typeof message === "string" ? message : "" }
  }
  if (id === "") return undefined
  return { ID: id, Status: status, CreatedAt: typeof c === "number" ? c : 0, Error: error, Reason: reason }
}

const encodeBase64 = (b: Uint8Array): string => Buffer.from(b).toString("base64")

/** startVideo creates the job and answers with its tray item. */
const startVideo = (u: UI, r: Req, w: Res, prompt: string, q: VideoRequest, picture: Uint8Array | undefined) =>
  Effect.gen(function* () {
    const m = videoModel(u, q.Model)
    if (m === undefined) return yield* labOutcome(u, r, w, { Error: "Choose a video model." })
    const req: Record<string, unknown> = {
      fps: m.FPS,
      frames: m.Frames,
      height: m.Height,
      input: { kind: "text" }
    }
    if (picture !== undefined && picture.length > 0) req.input_reference = encodeBase64(picture)
    req.model = m.ID
    if (q.Negative !== "") req.negative_prompt = q.Negative
    req.prompt = prompt
    req.width = m.Width
    const res = yield* u.call(r, "POST", "/v1/videos", "application/json", new TextEncoder().encode(goJSON(req)))
    let msg = apiError(res)
    if (msg !== "") {
      // One job runs at a time; the words stay in the prompt for the next try.
      if (new TextDecoder().decode(res.body).includes("video_job_busy")) {
        msg = "One video at a time. Stop the one that’s running, or send this when it finishes."
      }
      return yield* labOutcome(u, r, w, { Error: msg })
    }
    const job = decodeJob(res)
    if (job === undefined) {
      return yield* labOutcome(u, r, w, { Error: "The video service returned an unexpected response." })
    }
    const owner = ownerOf(u, r)
    notesOf(u).put(owner, job.ID, prompt)
    notesOf(u).setVideo(owner, job.ID, q)
    w.headers.set("HX-Retarget", "#lab-items")
    w.headers.set("HX-Reswap", "afterbegin")
    const v = videoItem(u, job, notesOf(u).get(owner, job.ID))
    v.Fresh = true
    yield* u.fragment(r, w, "lab", "lab-item", v)
  })

/** labVideoAgain makes a job's video again: same words, model and picture. */
export const labVideoAgain = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const owner = ownerOf(u, r)
    const note = notesOf(u).get(owner, r.pathValue("id"))
    const q = note?.data.video
    if (note === undefined || q === undefined) {
      return yield* labOutcome(u, r, w, { Error: "This video is gone. Describe it again." })
    }
    let picture: Uint8Array | undefined
    if (q.Picture !== "") {
      const kept = results(u).get(owner, q.Picture)
      if (kept === undefined) {
        return yield* labOutcome(u, r, w, { Error: "The starting picture has expired. Choose it again." })
      }
      picture = kept.body
    }
    yield* startVideo(u, r, w, note.prompt, q, picture)
  })

/** labVideoStatus is the tray item while a job runs. */
export const labVideoStatus = (u: UI, r: Req, w: Res) =>
  Effect.flatMap(u.call(r, "GET", "/v1/videos/" + pathEscape(r.pathValue("id")), "", undefined), (res) =>
    videoRender(u, r, w, res)
  )

export const labVideoCancel = (u: UI, r: Req, w: Res) =>
  Effect.flatMap(u.call(r, "POST", "/v1/videos/" + pathEscape(r.pathValue("id")) + "/cancel", "", undefined), (res) =>
    videoRender(u, r, w, res)
  )

/** labVideoRemove deletes a job and its file. One still running stops first. */
export const labVideoRemove = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const id = r.pathValue("id")
    const owner = ownerOf(u, r)
    yield* u.call(r, "DELETE", "/v1/videos/" + pathEscape(id), "", undefined)
    notesOf(u).drop(owner, id)
    results(u).forget(owner, "video:" + owner + ":" + id)
    w.headers.set("Content-Type", "text/html; charset=utf-8")
  })

/** labActive says how many of the person's video jobs and scripts are running, for other pages. */
export const labActive = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const counts: Record<string, number> = { speech: 0, video: 0 }
    const items: Array<LabItemView> = Auth.can(u.caller(r), "inference:video") ? yield* videoItems(u, r) : []
    for (const it of [...items, ...speechItems(u, r)]) if (it.Active) counts[it.Tool] = (counts[it.Tool] ?? 0) + 1
    w.headers.set("Content-Type", "application/json")
    w.headers.set("Cache-Control", "no-store")
    w.write(JSON.stringify(counts) + "\n")
  })

/**
 * labVideoContent plays the result, with byte ranges, which Safari needs. The first request keeps
 * the video in the result store under this person and job (03-M6), so the player's further range
 * requests are served from memory; once evicted, it is fetched again.
 */
export const labVideoContent = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const owner = ownerOf(u, r)
    const key = "video:" + owner + ":" + r.pathValue("id")
    let kept = results(u).get(owner, key)
    if (kept === undefined) {
      const res = yield* u.call(r, "GET", "/v1/videos/" + pathEscape(r.pathValue("id")) + "/content", "", undefined)
      if (res.status !== 200) {
        notFound(w)
        return
      }
      const ctype = res.headers?.get("Content-Type") ?? ""
      results(u).putAs(key, owner, ctype, res.body)
      kept = { owner, ctype, body: res.body, at: 0 }
    }
    w.headers.set("Content-Type", kept.ctype)
    w.headers.set("Cache-Control", "private, no-store")
    w.headers.set("X-Content-Type-Options", "nosniff")
    serveContent(r, w, kept.body)
  })

/** videoRender answers with a job's tray item; a job the API has forgotten leaves the tray. */
const videoRender = (u: UI, r: Req, w: Res, res: APIResult) => {
  const owner = ownerOf(u, r)
  const job = res.status === 404 ? undefined : decodeJob(res)
  if (job === undefined) {
    notesOf(u).drop(owner, r.pathValue("id"))
    w.headers.set("Content-Type", "text/html; charset=utf-8")
    return Effect.void
  }
  return u.fragment(r, w, "lab", "lab-item", videoItem(u, job, notesOf(u).get(owner, job.ID)))
}

/** videoItems are the person's video jobs. */
export const videoItems = (u: UI, r: Req) =>
  Effect.gen(function* () {
    const owner = ownerOf(u, r)
    const out: Array<LabItemView> = []
    for (const id of notesOf(u).videos(owner)) {
      const res = yield* u.call(r, "GET", "/v1/videos/" + pathEscape(id), "", undefined)
      const job = res.status === 404 ? undefined : decodeJob(res)
      if (job === undefined) {
        notesOf(u).drop(owner, id)
        continue
      }
      out.push(videoItem(u, job, notesOf(u).get(owner, id)))
    }
    return out
  })

/** videoFailure says why a job failed, in words and with what to do next. */
export const videoFailure = (code: string, message: string): string => {
  switch (code) {
    case "insufficient_memory":
      return "There isn’t enough free memory to make this. Free memory on Running or close apps, then try again."
    case "model_install_consent_required":
      return "This model isn’t fully installed. Finish installing it, then try again."
  }
  return message !== "" ? message : "This video didn’t finish. Try again."
}

const CANCELLED: Readonly<Record<string, string>> = {
  cancelled: "Stopped. Nothing was saved.",
  deadline: "Stopped: this took longer than this model allows.",
  shutdown: "Stopped: LocalBase was shutting down. Try again.",
  backend: "The video runtime stopped this. Try again."
}

/** videoItem describes a job for the tray. */
export const videoItem = (u: UI, job: VideoJobView, note: LabNote | undefined): LabItemView => {
  const at = job.CreatedAt * 1000
  const now = Date.now()
  const v = itemView({
    ID: job.ID,
    Tool: "video",
    Status: job.Status,
    Active: job.Status === "queued" || job.Status === "in_progress",
    At: at,
    // Go's time.Unix(0, 0) is not its zero time: it says how long ago 1970 was.
    Ago: agoText(at === 0 ? 1 : at, now),
    Shape: "square"
  })
  if (note !== undefined) {
    v.Caption = note.caption
    v.Prompt = note.prompt
    const q = note.data.video
    if (q !== undefined) {
      v.Again = true
      if (q.Picture !== "") v.Thumb = "/app/lab/results/" + q.Picture
      const m = videoModel(u, q.Model)
      if (m !== undefined) {
        v.Shape = m.Shape()
        v.Length = m.Seconds()
        v.Slow = v.Active && m.Deadline > 0 && now - at > m.Deadline / 2
        if (m.Deadline > 0) v.Limit = m.Limit()
      }
    }
  }
  switch (job.Status) {
    case "queued":
      v.Message = "Waiting for its turn…"
      break
    case "in_progress":
      v.Message = "Making the video…"
      v.Elapsed = elapsedText(now - at)
      break
    case "completed":
      v.Video = "/app/lab/video/" + job.ID + "/content"
      break
    case "failed": {
      const code = job.Error?.Code ?? ""
      v.Message = videoFailure(code, job.Error?.Message ?? "")
      v.NeedsMemory = code === "insufficient_memory"
      break
    }
    case "cancelled":
      v.Message = CANCELLED[job.Reason] ?? "Stopped. Nothing was saved."
  }
  v.Announce = job.Status === "completed" ? "The video is ready." : v.Message
  return v
}
