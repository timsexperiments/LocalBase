// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Server-side AI SDK 7 adapter for LocalBase's asynchronous video jobs. */
import type { Experimental_VideoModelV4 } from "@ai-sdk/provider"
import { setTimeout as delay } from "node:timers/promises"

interface Profile {
  mode: string
  width: number
  height: number
  frames: number
  fps: number
}
interface Job {
  id: string
  status: string
  error?: { message?: string }
}

export function localBaseVideo(
  modelId: string,
  options: { baseURL: string; apiKey: string; timeoutMs?: number }
): Experimental_VideoModelV4 {
  const base = options.baseURL.replace(/\/+$/, "")
  return {
    specificationVersion: "v4",
    provider: "localbase.video",
    modelId,
    maxVideosPerCall: 1,
    async doGenerate(o) {
      const timeout = AbortSignal.timeout(options.timeoutMs ?? 30 * 60_000)
      const signal = o.abortSignal ? AbortSignal.any([timeout, o.abortSignal]) : timeout
      const headers = new Headers()
      for (const [k, v] of Object.entries(o.headers ?? {})) if (v !== undefined) headers.set(k, v)
      headers.set("authorization", "Bearer " + options.apiKey)
      headers.set("content-type", "application/json")
      const request = async (path: string, body?: unknown) => {
        const response = await fetch(base + path, {
          signal,
          headers,
          redirect: "error",
          ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) })
        })
        if (!response.ok) {
          const error = (await response.json().catch(() => null)) as { error?: { message?: string } } | null
          throw Error(error?.error?.message ?? "LocalBase video request failed (" + response.status + ")")
        }
        return response
      }
      const info = (await (await request("/models/" + encodeURIComponent(modelId))).json()) as {
        video_profile?: Profile
      }
      const p = info.video_profile
      if (!p || !["t2v", "ti2v"].includes(p.mode))
        throw Error("Choose a text or text/image video model with a published video profile.")
      const size = p.width + "x" + p.height
      const [w = 0, h = 0] = (o.aspectRatio ?? "").split(":").map(Number)
      if (
        (o.resolution && o.resolution !== size) ||
        (o.fps !== undefined && o.fps !== p.fps) ||
        (o.duration !== undefined && o.duration !== (p.frames - 1) / p.fps) ||
        (o.aspectRatio && o.aspectRatio !== "adaptive" && w * p.height !== h * p.width)
      )
        throw Error("This model generates " + size + " at " + p.fps + " fps for " + p.frames + " frames.")
      if (
        o.n !== 1 ||
        o.seed !== undefined ||
        o.frameImages?.length ||
        o.inputReferences?.length ||
        o.generateAudio ||
        !o.prompt
      )
        throw Error("Provide one text prompt and optionally one inline PNG, without seed or audio.")
      let reference: string | undefined
      if (o.image) {
        if (p.mode !== "ti2v" || o.image.type !== "file" || o.image.mediaType !== "image/png")
          throw Error("This input requires a text/image video model and inline PNG.")
        reference =
          "data:image/png;base64," +
          (typeof o.image.data === "string" ? o.image.data : Buffer.from(o.image.data).toString("base64"))
      }
      let job = (await (
        await request("/videos", {
          model: modelId,
          prompt: o.prompt,
          width: p.width,
          height: p.height,
          fps: p.fps,
          frames: p.frames,
          input: { kind: "text" },
          input_reference: reference
        })
      ).json()) as Job
      const path = "/videos/" + encodeURIComponent(job.id)
      try {
        while (job.status === "queued" || job.status === "in_progress") {
          await delay(500, undefined, { signal })
          job = (await (await request(path)).json()) as Job
        }
        if (job.status !== "completed") throw Error(job.error?.message ?? "Video job " + job.status)
        const res = await request(path + "/content")
        return {
          videos: [{ type: "binary", mediaType: "video/mp4", data: new Uint8Array(await res.arrayBuffer()) }],
          warnings: [],
          response: { timestamp: new Date(), modelId, headers: undefined }
        }
      } catch (err) {
        if (job.status === "queued" || job.status === "in_progress")
          await fetch(base + path + "/cancel", {
            method: "POST",
            headers,
            signal: AbortSignal.timeout(5000),
            redirect: "error"
          })
            .then((r) => r.body?.cancel())
            .catch(() => {})
        throw err
      }
    }
  }
}
