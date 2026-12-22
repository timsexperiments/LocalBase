// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * sd-server's video jobs. A job completes with a small AVI on its second poll. A prompt starting
 * "fake:slow" keeps it generating, "fake:fail" fails it, "fake:cancel" ends it cancelled and
 * "fake:bad-media" completes it with bytes that are not an AVI.
 */
import { appendLine, body, type Handler, str, stringify, text } from "./wire.ts"

interface Job {
  readonly id: string
  readonly prompt: string
  readonly frames: number
  readonly fps: number
  polls: number
}

const jobs = new Map<string, Job>()

const now = () => Math.floor(Date.now() / 1000)
const whole = (value: unknown) => (typeof value === "number" ? Math.trunc(value) : 0)

/** A RIFF/AVI header with a frame count marker. */
const avi = (frames: number) => {
  const bytes = Buffer.alloc(64)
  bytes.write("RIFF")
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write("AVI ", 8)
  bytes.write(`frames=${frames}`, 12)
  return bytes
}

export const videoSubmit: Handler = async (request) => {
  const req = await body(request)
  appendLine("GGML_FAKE_VIDEO_LOG", stringify(req))
  const id = `job_${jobs.size + 1}`
  const frames = whole(req["video_frames"])
  jobs.set(id, { id, prompt: str(req["prompt"]), frames, fps: whole(req["fps"]), polls: 0 })
  return text(stringify({ id, kind: "vid_gen", status: "queued", created: now() }))
}

const state = (job: Job) => {
  if (job.prompt.startsWith("fake:slow") || job.polls < 2) return { status: "generating" }
  if (job.prompt.startsWith("fake:fail")) return { status: "failed" }
  if (job.prompt.startsWith("fake:cancel")) return { status: "cancelled" }
  const media = job.prompt.startsWith("fake:bad-media") ? Buffer.from("not a video container") : avi(job.frames)
  const result = {
    output_format: "avi",
    mime_type: "video/x-msvideo",
    fps: job.fps,
    frame_count: job.frames,
    b64_json: media.toString("base64")
  }
  return { status: "completed", result }
}

export const videoJob =
  (id: string): Handler =>
  () => {
    const job = jobs.get(id)
    if (job === undefined) return text("404 page not found\n", 404)
    job.polls++
    return text(stringify({ id, kind: "vid_gen", created: now(), ...state(job) }))
  }
