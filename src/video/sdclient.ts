// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The stable-diffusion.cpp video API. Requests go through node:http, because Bun's fetch would send
 * loopback traffic to an HTTP_PROXY. Redirects are refused.
 */
import { Effect, Schema, Result } from "effect"
import { makeAgents, nodeRequest } from "../localhttp/nodeFetch.ts"
import { marshalSorted } from "../shared/json.ts"
import { quoted } from "../termsafe/termsafe.ts"
import type { Endpoint } from "../runtime/access.ts"
import { ClientError, invalidResponse, type VideoError, fromUnknown, videoError } from "./errors.ts"
import type { BackendJob, Media } from "./jobs.ts"
import { isObject } from "../shared/guards.ts"
import { BodyTooLargeError, readBounded } from "../shared/body.ts"
import { jsonReader, valueReader } from "../shared/schema.ts"

export const DEFAULT_MAX_RESPONSE_BYTES = 32 << 20
export const DEFAULT_MAX_MEDIA_BYTES = 23 << 20

const JOB_ID = /^[A-Za-z0-9_-]{1,128}$/

/** What a client exchange fails with. */
export type ClientFailure = ClientError | VideoError

const agents = makeAgents()

/** A loopback base URL, written literally: parsing would turn 127.1 or 0x7f.0.0.1 into 127.0.0.1. */
const BASE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(127\.0\.0\.1|\[::1\])(:[0-9]*)?\/?\??#?$/

/** The message for a failed request. */
const urlErrorText = (method: string, url: string, err: string) =>
  `${method[0]}${method.slice(1).toLowerCase()} ${quoted(url)}: ${err}`

const EnvelopeSchema = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(JOB_ID)),
  kind: Schema.Literal("vid_gen"),
  status: Schema.Literals(["queued", "generating", "completed", "failed", "cancelled"]),
  result: Schema.optionalKey(Schema.Unknown),
  created: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})
type Envelope = typeof EnvelopeSchema.Type
const readEnvelope = jsonReader(EnvelopeSchema)

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0))
const readMedia = valueReader(
  Schema.Struct({
    fps: PositiveInt,
    frame_count: PositiveInt,
    b64_json: Schema.NonEmptyString,
    output_format: Schema.String,
    mime_type: Schema.String
  }),
  { unknownKeys: "refuse" }
)

const STD_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** Padded, newlines ignored, anything else refused. */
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

/** The sd-server request body. */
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
  if (isObject(g)) {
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
      out["init_image"] = (isObject(portrait) ? portrait["data"] : undefined) ?? null
      out["audio"] = { format: "wav", data: (isObject(audio) ? audio["data"] : undefined) ?? null }
      break
    }
    case "image": {
      const image = input["image"]
      out["init_image"] = (isObject(image) ? image["data"] : undefined) ?? null
      break
    }
  }
  return out
}

export class Client {
  maxResponse = DEFAULT_MAX_RESPONSE_BYTES
  maxMedia = DEFAULT_MAX_MEDIA_BYTES

  private constructor(
    /** scheme://host[:port], without a path */
    private readonly origin: string,
    private readonly access: () => Endpoint["headers"]
  ) {}

  /**
   * Accepts only http://127.0.0.1:<port>/ or http://[::1]:<port>/, so a DNS change cannot redirect
   * video traffic. `access` gives the headers the backend running now needs.
   */
  static make(baseUrl: string, access: () => Endpoint["headers"] = () => ({})): Effect.Effect<Client, ClientError> {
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
      return Effect.succeed(new Client(`http://${m[2] ?? ""}${m[3] ?? ""}`, access))
    })
  }

  private endpoint(path: string): string {
    return this.origin + path
  }

  /** Posts the native input. */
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
    })
  }

  private job(method: string, url: string, body?: string): Effect.Effect<Envelope, ClientFailure> {
    const self = this
    return Effect.gen(function* () {
      const headers = new Headers(self.access())
      if (body !== undefined) headers.set("Content-Type", "application/json")
      const res = yield* Effect.tryPromise({
        try: (signal) => nodeRequest({ url: new URL(url), method, headers, body, signal, agents }),
        catch: (e) => fromUnknown(e)
      }).pipe(Effect.mapError((e) => videoError(urlErrorText(method, url, e.message), e.cause)))
      return yield* Effect.gen(function* () {
        const status = res.status
        // A 3xx without a Location is returned as it is; any other redirect is refused.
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
        const raw = yield* readBounded(res, self.maxResponse).pipe(
          Effect.mapError((e) => (e instanceof BodyTooLargeError ? tooLarge : fromUnknown(e.cause)))
        )
        return yield* Effect.mapError(Effect.fromResult(readEnvelope(raw)), invalidResponse)
      }).pipe(
        Effect.ensuring(
          // a body the reader took is already cancelled
          Effect.promise(async () => {
            if (res.body?.locked === false) await res.body.cancel().catch(() => {})
          })
        )
      )
    })
  }

  private media(raw: unknown): Effect.Effect<Media, ClientError> {
    const self = this
    return Effect.gen(function* () {
      const read = readMedia(raw)
      if (Result.isFailure(read)) return yield* invalidResponse()
      const { fps, frame_count: frames, b64_json: b64, output_format: format, mime_type: mime } = read.success
      if (!Object.hasOwn(MIME, format) || MIME[format] !== mime) return yield* invalidResponse()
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
