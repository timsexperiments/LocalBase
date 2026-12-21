// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The stable-diffusion.cpp video API (internal/video/sdclient.go, TS stable-diffusion-video-client.ts):
 * /sdcpp/v1/vid_gen and /sdcpp/v1/jobs/{id} on a numeric loopback address, with bounded responses
 * and checked container signatures.
 *
 * Requests go through node:http (localhttp's nodeRequest): Bun's fetch would send loopback traffic
 * to an HTTP_PROXY, which Go's client never does for 127.0.0.1 or ::1. Redirects are refused, as
 * Go's CheckRedirect refuses them.
 */
import { Effect } from "effect"
import { makeAgents, nodeRequest } from "../localhttp/nodeFetch.ts"
import { marshalSorted } from "../obs/json.ts"
import { goQuote } from "../termsafe/termsafe.ts"
import * as GoJson from "../models/gojson.ts"
import { ClientError, invalidResponse, type VideoError, fromUnknown, videoError } from "./errors.ts"
import type { BackendJob, Media } from "./jobs.ts"

export const DEFAULT_MAX_RESPONSE_BYTES = 32 << 20
export const DEFAULT_MAX_MEDIA_BYTES = 23 << 20

const JOB_ID = /^[A-Za-z0-9_-]{1,128}$/

/** What a client exchange fails with. */
export type ClientFailure = ClientError | VideoError

const agents = makeAgents()

/**
 * http://127.0.0.1[:port][/] or http://[::1][:port][/], as Go's url.Parse and the checks of NewClient
 * accept them (an empty query or fragment marker included). The WHATWG parser is not used: it would
 * turn 127.1 or 0x7f.0.0.1 into 127.0.0.1, which Go refuses.
 */
const BASE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(127\.0\.0\.1|\[::1\])(:[0-9]*)?\/?\??#?$/

/** Go's url.Error text for a failed request: `Post "http://…": <err>`. */
const urlErrorText = (method: string, url: string, err: string) =>
  `${method[0]}${method.slice(1).toLowerCase()} ${goQuote(url)}: ${err}`

/**
 * Go's x == float64(int64(x)) (and float64(int(x)) on 64-bit): an integer that int64 holds. At 2^63
 * and above the conversion is out of range (amd64 gives -2^63), so Go refuses those values.
 */
const isInt64 = (x: number) => Number.isInteger(x) && x >= -(2 ** 63) && x < 2 ** 63

/** Reads at most limit + 1 bytes of a body, then stops reading it. */
const readBounded = async (body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array> => {
  if (body === null) return new Uint8Array()
  const reader = body.getReader()
  const chunks: Array<Uint8Array> = []
  let n = 0
  try {
    while (n <= limit) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      n += value.length
    }
  } finally {
    if (n > limit) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  const out = new Uint8Array(Math.min(n, limit + 1))
  let at = 0
  for (const c of chunks) {
    if (at >= out.length) break
    const part = c.subarray(0, out.length - at)
    out.set(part, at)
    at += part.length
  }
  return out
}

interface Envelope {
  readonly id: string
  readonly kind: string
  readonly status: string
  readonly result: GoJson.JValue
  readonly created: GoJson.JValue
}

const envelopeCodec = GoJson.struct<Envelope>("envelope", "video.envelope", {
  id: GoJson.field(GoJson.string),
  kind: GoJson.field(GoJson.string),
  status: GoJson.field(GoJson.string),
  result: GoJson.field(GoJson.anyValue),
  created: GoJson.field(GoJson.anyValue)
})

/** A JSON number as Go's float64 holds it; undefined for anything else (or out of range). */
const float = (v: GoJson.JValue | undefined): number | undefined => {
  if (v === undefined || v.t !== "number") return undefined
  const n = Number(v.text)
  return Number.isFinite(n) ? n : undefined
}

const STD_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** base64.StdEncoding.DecodeString: padded, newlines ignored, anything else refused. */
export const decodeStdBase64 = (s: string): Uint8Array | undefined => {
  const t = s.replace(/[\r\n]/g, "")
  if (!STD_BASE64.test(t)) return undefined
  return new Uint8Array(Buffer.from(t, "base64"))
}

const startsWith = (b: Uint8Array, s: string, at = 0) => {
  if (b.length < at + s.length) return false
  for (let i = 0; i < s.length; i++) if (b[at + i] !== s.charCodeAt(i)) return false
  return true
}

/** Whether b starts as a format's container does. */
export const containerSignature = (format: string, b: Uint8Array): boolean => {
  switch (format) {
    case "webm":
      return b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3
    case "webp":
      return b.length >= 12 && startsWith(b, "RIFF") && startsWith(b, "WEBP", 8)
    case "avi":
      return b.length >= 12 && startsWith(b, "RIFF") && startsWith(b, "AVI ", 8)
  }
  return false
}

const MIME: Record<string, string> = { webm: "video/webm", webp: "image/webp", avi: "video/x-msvideo" }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** The sd-server request body (TS toBackendVideoInput). */
export const backendInput = (input: Readonly<Record<string, unknown>>): Record<string, unknown> => {
  const out: Record<string, unknown> = { prompt: input["prompt"] ?? null }
  const names: ReadonlyArray<readonly [string, string]> = [
    ["negativePrompt", "negative_prompt"],
    ["width", "width"],
    ["height", "height"],
    ["videoFrames", "video_frames"],
    ["fps", "fps"],
    ["seed", "seed"],
    ["outputFormat", "output_format"]
  ]
  for (const [from, to] of names) if (Object.hasOwn(input, from)) out[to] = input[from] ?? null
  const g = input["generation"]
  if (isRecord(g)) {
    out["sample_params"] = {
      sample_method: g["sampler"] ?? null,
      scheduler: g["scheduler"] ?? null,
      sample_steps: g["steps"] ?? null,
      flow_shift: g["flowShift"] ?? null,
      guidance: { txt_cfg: g["cfgScale"] ?? null }
    }
  }
  switch (input["kind"]) {
    case "speech": {
      const portrait = input["portrait"]
      const audio = input["audio"]
      out["init_image"] = (isRecord(portrait) ? portrait["data"] : undefined) ?? null
      out["audio"] = { format: "wav", data: (isRecord(audio) ? audio["data"] : undefined) ?? null }
      break
    }
    case "image": {
      const image = input["image"]
      out["init_image"] = (isRecord(image) ? image["data"] : undefined) ?? null
      break
    }
  }
  return out
}

/** Talks to one backend. */
export class Client {
  maxResponse = DEFAULT_MAX_RESPONSE_BYTES
  maxMedia = DEFAULT_MAX_MEDIA_BYTES

  private constructor(
    /** scheme://host[:port], without a path */
    private readonly origin: string
  ) {}

  /**
   * Accepts only http://127.0.0.1:<port>/ or http://[::1]:<port>/, so a DNS change cannot redirect
   * video traffic.
   */
  static make(baseUrl: string): Effect.Effect<Client, ClientError> {
    return Effect.suspend(() => {
      const m = BASE.exec(baseUrl)
      if (m === null || m[1]?.toLowerCase() !== "http") {
        return Effect.fail(
          new ClientError({
            code: "invalid_base_url",
            message: "Video backend URL must use a numeric loopback HTTP URL without a path.",
            status: 0
          })
        )
      }
      return Effect.succeed(new Client(`http://${m[2] ?? ""}${m[3] ?? ""}`))
    })
  }

  private endpoint(path: string): string {
    return this.origin + path
  }

  /** Posts the native input (toBackendVideoInput). */
  submit(input: Readonly<Record<string, unknown>>): Effect.Effect<BackendJob, ClientFailure> {
    const self = this
    return Effect.gen(function* () {
      const body = marshalSorted(backendInput(input))
      const env = yield* self.job("POST", self.endpoint("/sdcpp/v1/vid_gen"), body)
      if (env.status !== "queued" && env.status !== "generating") return yield* invalidResponse()
      return { id: env.id, status: env.status }
    }).pipe(Effect.withSpan("video.submit"))
  }

  /** Reads a job, decoding its media when completed. */
  get(id: string): Effect.Effect<BackendJob, ClientFailure> {
    const self = this
    return Effect.gen(function* () {
      if (!JOB_ID.test(id)) {
        return yield* new ClientError({ code: "invalid_job_id", message: "Video job ID is invalid.", status: 0 })
      }
      const env = yield* self.job("GET", self.endpoint("/sdcpp/v1/jobs/" + encodeURIComponent(id)))
      if (env.id !== id) return yield* invalidResponse()
      switch (env.status) {
        case "queued":
        case "generating":
        case "failed":
        case "cancelled":
          return { id: env.id, status: env.status }
        case "completed":
          return { id: env.id, status: "completed", media: yield* self.media(env.result) }
      }
      return yield* invalidResponse()
    }).pipe(Effect.withSpan("video.get"))
  }

  private job(method: string, url: string, body?: string): Effect.Effect<Envelope, ClientFailure> {
    const self = this
    return Effect.gen(function* () {
      const headers = new Headers()
      if (body !== undefined) headers.set("Content-Type", "application/json")
      const res = yield* Effect.tryPromise({
        try: (signal) => nodeRequest({ url: new URL(url), method, headers, body, signal, agents }),
        catch: (e) => fromUnknown(e)
      }).pipe(Effect.mapError((e) => videoError(urlErrorText(method, url, e.message), e.cause)))
      const consumed = { done: false }
      return yield* Effect.gen(function* () {
        const status = res.status
        // Go's http.Client returns a 3xx without a Location as it is; otherwise CheckRedirect fails and
        // the url.Error carries the Location value, not the request URL.
        const location = res.headers.get("location") ?? ""
        if ([301, 302, 303, 307, 308].includes(status) && location !== "") {
          return yield* videoError(urlErrorText(method, location, "redirect refused"))
        }
        if (status < 200 || status > 299) {
          return yield* new ClientError({
            code: "backend_request_failed",
            status,
            message: `Video backend request failed with HTTP ${status}.`
          })
        }
        const tooLarge = new ClientError({
          code: "backend_response_too_large",
          message: "Video backend response exceeds the configured limit.",
          status: 0
        })
        const length = res.headers.get("content-length")
        if (length !== null && /^[0-9]+$/.test(length.trim()) && Number(length.trim()) > self.maxResponse) {
          return yield* tooLarge
        }
        const raw = yield* Effect.tryPromise({
          try: () => readBounded(res.body, self.maxResponse),
          catch: (e) => fromUnknown(e)
        })
        consumed.done = true
        if (raw.length > self.maxResponse) return yield* tooLarge
        const decoded = GoJson.unmarshal(raw, envelopeCodec)
        const env = decoded.value
        const created = float(env.created)
        if (
          decoded.err !== undefined ||
          !JOB_ID.test(env.id) ||
          env.kind !== "vid_gen" ||
          created === undefined ||
          created < 0 ||
          !isInt64(created)
        ) {
          return yield* invalidResponse()
        }
        switch (env.status) {
          case "queued":
          case "generating":
          case "completed":
          case "failed":
          case "cancelled":
            return env
        }
        return yield* invalidResponse()
      }).pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            if (!consumed.done && res.body !== null) await res.body.cancel().catch(() => {})
          })
        )
      )
    })
  }

  private media(raw: GoJson.JValue): Effect.Effect<Media, ClientError> {
    const self = this
    return Effect.gen(function* () {
      if (raw.t !== "object") return yield* invalidResponse()
      const r = new Map<string, GoJson.JValue>()
      for (const [k, v] of raw.entries) {
        // a number out of float64's range is Unmarshal's error
        if (v.t === "number" && float(v) === undefined) return yield* invalidResponse()
        r.set(k, v)
      }
      for (const k of r.keys()) {
        if (!["fps", "frame_count", "b64_json", "output_format", "mime_type"].includes(k)) {
          return yield* invalidResponse()
        }
      }
      const str = (k: string) => {
        const v = r.get(k)
        return v !== undefined && v.t === "string" ? v.v : ""
      }
      const format = str("output_format")
      const mime = str("mime_type")
      const want = Object.hasOwn(MIME, format) ? MIME[format] : undefined
      const fps = float(r.get("fps"))
      const frames = float(r.get("frame_count"))
      const b64 = str("b64_json")
      if (
        want === undefined ||
        mime !== want ||
        fps === undefined ||
        fps <= 0 ||
        !isInt64(fps) ||
        frames === undefined ||
        frames <= 0 ||
        !isInt64(frames) ||
        b64 === ""
      ) {
        return yield* invalidResponse()
      }
      const tooLarge = new ClientError({
        code: "backend_media_too_large",
        message: "Video backend media exceeds the configured limit.",
        status: 0
      })
      if (b64.length > Math.floor((self.maxMedia + 2) / 3) * 4) return yield* tooLarge
      const data = decodeStdBase64(b64)
      if (data === undefined) return yield* invalidResponse()
      if (data.length > self.maxMedia) return yield* tooLarge
      if (!containerSignature(format, data)) return yield* invalidResponse()
      return { data, mimeType: mime, format, fps, frames }
    })
  }
}
