// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * POST /v1/audio/speech. tts-server streams raw PCM16 from /v1/generate; CrispASR answers its own
 * /v1/audio/speech. The gateway returns WAV or PCM, or streams them as audio or server-sent events.
 */
import { Data, Effect, Scope } from "effect"
import { HttpServerResponse } from "effect/http"
import type { TTSRuntime } from "../../catalog/spec.ts"
import { makeFetch } from "../../localhttp/localhttp.ts"
import { ModelNotFoundError, NotConfiguredError } from "../../runtime/errors.ts"
import { SPEECH_MAX_FRAMES, SPEECH_SAMPLE_RATE } from "../../runtime/speech.ts"
import { voiceFile } from "../../runtime/target.ts"
import { AUDIO_TRUNCATED_HEADER } from "../httpx/audio.ts"
import * as ApiError from "../httpx/errors.ts"
import * as hooks from "../httpx/hooks.ts"
import { utf8Text } from "../httpx/encode.ts"
import { isObject } from "../../shared/guards.ts"
import { decodeBody, MAX_REQUEST_BYTES, readBounded } from "../httpx/json.ts"
import { typeName } from "../../shared/guards.ts"
import { HttpServerRequest } from "effect/http"
import { CurrentRequestId, clientGone, type Handler, leased, type ServiceLease } from "./handler.ts"
import { backendCall, backendGone, cancelled, memoryInterrupted, runtimeError } from "./relay.ts"
import { BodyTooLargeError, readBounded as readResponse } from "../../shared/body.ts"
import { Inference } from "./telemetry.ts"
import { MAX_LISTED_KEYS, shortKey } from "./validate.ts"

export const SPEECH_MAX_INPUT_CHARS = 256
export const SPEECH_MAX_PCM_BYTES = SPEECH_MAX_FRAMES * 1920 * 2
export const SPEECH_PCM_TYPE = "audio/pcm;rate=24000;channels=1;encoding=s16le"
export const SPEECH_TIMEOUT_MS = 120_000
/** A cancelled generation frees the backend within seconds, so one busy for longer is stuck. */
const BUSY_LIMIT_MS = 10_000
const BUSY_RETRY_MS = 100

export const BUILT_IN_VOICES = ["default", "harbor", "willow", "af_heart", "af_bella"]
export const CUSTOM_VOICE = /^voice-[0-9a-f]{12}$/

const speechFetch = makeFetch(SPEECH_TIMEOUT_MS)

export interface SpeechRequest {
  model: string
  input: string
  voice: string
  responseFormat: string
  streamFormat: string
}

/** Strict keys, input 1-256 code points, a built-in or custom voice id, wav|pcm, audio|sse, speed 1. */
export const validateSpeech = (
  value: unknown
): { readonly req: SpeechRequest | undefined; readonly issues: Array<string>; readonly param: string | undefined } => {
  if (!isObject(value)) {
    return {
      req: undefined,
      issues: [": Invalid input: expected object, received " + typeName(value)],
      param: undefined
    }
  }
  const values = new Map(Object.entries(value))
  const issues: Array<string> = []
  let param: string | undefined
  const str = (k: string): string | undefined => {
    if (!values.has(k)) return undefined
    const v = values.get(k)
    if (typeof v !== "string") {
      issues.push(`${k}: Invalid input: expected string`)
      return ""
    }
    return v
  }
  const req: SpeechRequest = { model: "", input: "", voice: "", responseFormat: "wav", streamFormat: "" }
  const m = str("model")
  if (m === undefined) issues.push("model: Invalid input: expected string, received undefined")
  else if (m.trim() === "") issues.push("model: model must not be empty")
  else req.model = m
  const input = str("input")
  if (input === undefined) issues.push("input: Invalid input: expected string, received undefined")
  else {
    const n = [...input].length
    if (n === 0) issues.push("input: input must not be empty")
    else if (n > SPEECH_MAX_INPUT_CHARS)
      issues.push(`input: input must not exceed ${SPEECH_MAX_INPUT_CHARS} characters`)
    req.input = input
  }
  const voice = str("voice")
  if (voice === undefined) issues.push("voice: Invalid input: expected string, received undefined")
  else if (!BUILT_IN_VOICES.includes(voice) && !CUSTOM_VOICE.test(voice)) {
    issues.push(`voice: voice must be one of ${BUILT_IN_VOICES.join(", ")} or a custom voice id`)
  } else req.voice = voice
  const rf = str("response_format")
  if (rf !== undefined) {
    if (rf !== "wav" && rf !== "pcm") {
      issues.push("response_format: response_format supports only 'wav' or 'pcm'")
      param = "response_format"
    } else req.responseFormat = rf
  }
  const sf = str("stream_format")
  if (sf !== undefined) {
    if (sf !== "audio" && sf !== "sse") issues.push("stream_format: stream_format supports only 'audio' or 'sse'")
    else req.streamFormat = sf
  }
  if (values.has("speed") && values.get("speed") !== 1) issues.push("speed: speed must be 1")
  if (values.has("instructions")) issues.push("instructions: instructions are not supported")
  let unknown = 0
  for (const k of values.keys()) {
    if (!["model", "input", "voice", "response_format", "stream_format", "speed", "instructions"].includes(k)) {
      if (++unknown <= MAX_LISTED_KEYS) issues.push(`: Unrecognized key: "${shortKey(k)}"`)
    }
  }
  if (unknown > MAX_LISTED_KEYS) issues.push("and more")
  return { req, issues, param }
}

/** llama-tts models take default, custom voices and their reference voices. */
export const ttsVoiceAllowed = (rt: TTSRuntime | undefined, voice: string): boolean => {
  if (rt === undefined) return false
  if (rt.kind === "llama-tts") {
    if (voice === "default" || CUSTOM_VOICE.test(voice)) return true
    return rt.referenceVoices.some((v) => v.name === voice)
  }
  return rt.voices.some((v) => v.name === voice)
}

/** The 44-byte PCM16 mono 24 kHz header (size -1: streaming). */
export const wavHeader = (dataBytes: number): Uint8Array => {
  const h = new Uint8Array(44)
  const dv = new DataView(h.buffer)
  h.set(new TextEncoder().encode("RIFF"), 0)
  h.set(new TextEncoder().encode("WAVEfmt "), 8)
  h.set(new TextEncoder().encode("data"), 36)
  const size = dataBytes >= 0 ? dataBytes >>> 0 : 0xffffffff
  const riff = dataBytes >= 0 ? (36 + dataBytes) >>> 0 : 0xffffffff
  dv.setUint32(4, riff, true)
  dv.setUint32(16, 16, true)
  dv.setUint16(20, 1, true)
  dv.setUint16(22, 1, true)
  dv.setUint32(24, SPEECH_SAMPLE_RATE, true)
  dv.setUint32(28, SPEECH_SAMPLE_RATE * 2, true)
  dv.setUint16(32, 2, true)
  dv.setUint16(34, 16, true)
  dv.setUint32(40, size, true)
  return h
}

/**
 * The data chunk of a 24 kHz mono 16-bit PCM WAV, undefined for anything else.
 * Other chunks (such as a C2PA manifest) are skipped.
 */
export const wavSamples = (b: Uint8Array): Uint8Array | undefined => {
  const tag = (at: number) => String.fromCharCode(...b.subarray(at, at + 4))
  if (b.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return undefined
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength)
  let formatOK = false
  for (let off = 12; off + 8 <= b.length;) {
    const id = tag(off)
    const size = dv.getUint32(off + 4, true)
    const body = off + 8
    if (size > b.length - body) return undefined
    if (id === "fmt ") {
      formatOK =
        size >= 16 &&
        dv.getUint16(body, true) === 1 &&
        dv.getUint16(body + 2, true) === 1 &&
        dv.getUint32(body + 4, true) === SPEECH_SAMPLE_RATE &&
        dv.getUint16(body + 14, true) === 16
    } else if (id === "data") {
      if (!formatOK) return undefined
      return b.subarray(body, body + size)
    }
    off = body + size + (size % 2)
  }
  return undefined
}

/** The answer for the request's format and streaming. */
export const writeSpeech = (
  req: SpeechRequest,
  pcm: Uint8Array,
  headers: Record<string, string>
): HttpServerResponse.HttpServerResponse => {
  const wav = req.responseFormat === "wav"
  switch (req.streamFormat) {
    case "audio":
      return HttpServerResponse.uint8Array(wav ? Buffer.concat([wavHeader(-1), pcm]) : pcm, {
        status: 200,
        headers,
        contentType: wav ? "audio/wav" : SPEECH_PCM_TYPE
      })
    case "sse": {
      const event = (v: Record<string, string>) => `data: ${JSON.stringify(v)}\n\n`
      let out = ""
      if (wav) out += event({ type: "speech.audio.delta", audio: Buffer.from(wavHeader(-1)).toString("base64") })
      out += event({ type: "speech.audio.delta", audio: Buffer.from(pcm).toString("base64") })
      out += event({ type: "speech.audio.done" })
      return HttpServerResponse.text(out, {
        status: 200,
        headers: { ...headers, "cache-control": "no-cache" },
        contentType: "text/event-stream"
      })
    }
  }
  const body = wav ? Buffer.concat([wavHeader(pcm.length), pcm]) : pcm
  return HttpServerResponse.uint8Array(body, {
    status: 200,
    headers: { ...headers, "content-length": String(body.length) },
    contentType: wav ? "audio/wav" : SPEECH_PCM_TYPE
  })
}

/** Why speech could not be made. */
class SpeechFailure extends Data.TaggedError("SpeechFailure")<{
  /** gone: the backend went away; busy: tts-server stayed busy; voice: the voice is not available; upstream: anything else. */
  readonly kind: "gone" | "busy" | "voice" | "upstream"
  readonly message: string
}> {}

const gone = () => new SpeechFailure({ kind: "gone", message: "the speech backend went away" })
const upstream = (message: string) => new SpeechFailure({ kind: "upstream", message })

const audioBody = (resp: Response, limit: number) =>
  readResponse(resp, limit).pipe(
    Effect.mapError((e) =>
      e instanceof BodyTooLargeError ? upstream("Speech output exceeds the native frame limit.") : gone()
    )
  )

/** PCM16 mono 24 kHz samples. */
const generateSpeech = (h: Handler, lease: ServiceLease, req: SpeechRequest, t: Inference, signal: AbortSignal) =>
  Effect.gen(function* () {
    const target = lease.target
    const call = (path: string, body: string) =>
      backendCall(
        h,
        t,
        lease,
        path,
        { headers: { "content-type": "application/json" }, body },
        signal,
        speechFetch
      ).pipe(
        Effect.tap((r) => Effect.sync(() => (t.upstreamStatus = r.status))),
        Effect.mapError(gone)
      )
    const busyLimit = h.opts.speechBusyForMs ?? BUSY_LIMIT_MS
    const accepted = Effect.fnUntraced(function* (path: string, body: string) {
      const busyUntil = Date.now() + busyLimit
      for (;;) {
        const resp = yield* call(path, body)
        if (resp.status !== 503) return resp
        yield* Effect.promise(() => resp.body?.cancel() ?? Promise.resolve())
        if (Date.now() > busyUntil) {
          yield* lease.kill()
          return yield* new SpeechFailure({
            kind: "busy",
            message:
              "The speech runtime was stuck on an earlier request and has been stopped. Try again to start it afresh."
          })
        }
        yield* Effect.sleep(BUSY_RETRY_MS)
      }
    })
    switch (target.backend.adapter) {
      case "crispasr/v1": {
        // WAV, not PCM: CrispASR always watermarks raw PCM (it cannot carry C2PA), so only WAV
        // honors the speech.provenance-marking opt-out. The samples are taken from its data chunk.
        const payload: Record<string, string> = { input: req.input, response_format: "wav" }
        if (req.voice !== "default") {
          const file = voiceFile(target, req.voice)
          if (file === "") {
            return yield* new SpeechFailure({
              kind: "voice",
              message: `Voice "${req.voice}" is not available with the ${target.backend.name} backend selected for this model on this device.`
            })
          }
          payload["voice"] = file
        }
        const resp = yield* accepted("/v1/audio/speech", JSON.stringify(payload))
        const wav = yield* audioBody(resp, SPEECH_MAX_PCM_BYTES * 4 + (1 << 20))
        if (resp.status !== 200) return yield* upstream(`Speech runtime rejected the request (HTTP ${resp.status}).`)
        const pcm = wavSamples(wav)
        if (pcm === undefined || pcm.length === 0 || pcm.length % 2 !== 0) {
          return yield* upstream("Speech runtime returned an unexpected audio format.")
        }
        return pcm
      }
      case "tts-server/v1": {
        const body = JSON.stringify({ input: req.input, voice: req.voice })
        const resp = yield* accepted("/v1/generate", body)
        if (resp.status !== 200) return yield* upstream(`Speech runtime rejected the request (HTTP ${resp.status}).`)
        if (
          resp.headers.get("x-audio-format") !== "s16le" ||
          resp.headers.get("x-sample-rate") !== String(SPEECH_SAMPLE_RATE)
        ) {
          return yield* upstream("Speech runtime returned an unexpected audio format.")
        }
        const pcm = yield* audioBody(resp, SPEECH_MAX_PCM_BYTES)
        if (pcm.length === 0 || pcm.length % (1920 * 2) !== 0) {
          return yield* upstream("Speech runtime returned audio that is not a whole number of frames.")
        }
        return pcm
      }
    }
    return yield* upstream(`${target.backend.name} does not generate speech in this LocalBase build`)
  })

/** POST /v1/audio/speech. */
export const speech = (h: Handler) =>
  leased((scope) =>
    Effect.gen(function* () {
      const started = Date.now()
      const request = yield* HttpServerRequest.HttpServerRequest
      if (Number(request.headers["content-length"] ?? "NaN") > MAX_REQUEST_BYTES)
        return yield* ApiError.payloadTooLarge()
      const raw = yield* readBounded(MAX_REQUEST_BYTES).pipe(
        Effect.mapError((e) => (e.aborted ? ApiError.clientClosed() : ApiError.invalidJson()))
      )
      if (raw.length > MAX_REQUEST_BYTES) return yield* ApiError.payloadTooLarge()
      const decoded = decodeBody(utf8Text(raw))
      if (decoded === undefined) return yield* ApiError.invalidJson()
      const v = validateSpeech(decoded.value)
      if (v.issues.length > 0 || v.req === undefined) {
        return yield* ApiError.badRequest("Validation failed: " + v.issues.join(", "), v.param)
      }
      const req = v.req
      const spec = h.opts.catalog.byId(req.model)
      if (spec !== undefined && spec.kind === "tts" && !ttsVoiceAllowed(spec.ttsRuntime, req.voice)) {
        return yield* ApiError.badRequest(`Voice "${req.voice}" is not supported by model "${req.model}".`)
      }
      if (CUSTOM_VOICE.test(req.voice)) {
        const voices = h.opts.voices
        const path = voices === undefined ? "" : yield* voices.resolve(req.voice).pipe(Effect.orElseSucceed(() => ""))
        if (path === "") {
          return yield* new ApiError.ApiError({
            status: 400,
            type: "invalid_request_error",
            code: "voice_not_found",
            message:
              "The requested custom voice does not exist. It may have been deleted; list voices at /_localbase/voices.",
            param: "voice"
          })
        }
      }
      const tts = h.opts.runtimes.tts
      if (tts === undefined) return yield* ApiError.notConfigured("TTS")
      const resolved = yield* Effect.result(tts.resolve(req.model))
      let id = ""
      if (resolved._tag === "Failure") {
        if (resolved.failure instanceof NotConfiguredError) return yield* ApiError.notConfigured("TTS")
        if (resolved.failure instanceof ModelNotFoundError) return yield* ApiError.modelNotFound(req.model)
      } else id = resolved.success
      yield* hooks.queue
      const lease = yield* tts.acquire(id).pipe(Effect.catch((err) => Effect.flip(runtimeError(err, id, "TTS"))))
      yield* hooks.admit
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => lease.release())
      )
      const t = new Inference({
        modality: "tts",
        modelId: lease.modelId,
        spec: h.opts.catalog.byId(lease.modelId),
        requestId: yield* CurrentRequestId,
        started,
        queueWaitMs: lease.waitedMs,
        active: 1,
        slots: 1,
        waiting: 0
      })
      yield* t.begin(lease.baseUrl)
      yield* Scope.addFinalizer(scope, t.finish("cancelled", 499, "request_aborted"))
      const ac = new AbortController()
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => ac.abort())
      )
      const made = yield* Effect.result(generateSpeech(h, lease, req, t, ac.signal))
      if (made._tag === "Failure") {
        const err = made.failure
        if (yield* clientGone) {
          yield* t.finish("cancelled", 499, "request_aborted")
          return cancelled()
        }
        if (lease.interrupted()) return yield* Effect.flip(memoryInterrupted(t))
        switch (err.kind) {
          case "voice":
            yield* t.finish("error", 400, "voice_not_supported")
            return yield* new ApiError.ApiError({
              status: 400,
              type: "invalid_request_error",
              code: "voice_not_supported",
              message: err.message,
              param: "voice"
            })
          case "gone":
            return yield* Effect.flip(backendGone(t, "TTS"))
          case "busy":
            yield* t.finish("error", 503, "backend_busy")
            return yield* ApiError.backendBusy(err.message)
          default:
            yield* t.finish("error", 502, "backend_error")
            return yield* ApiError.upstreamFailure(err.message)
        }
      }
      const pcm = made.success
      const headers: Record<string, string> = {}
      if (lease.target.backend.adapter === "tts-server/v1" && pcm.length === SPEECH_MAX_PCM_BYTES) {
        // tts-server stops at the frame cap and answers normally; the audio is kept as it is, and the
        // cut is made visible. Never the text.
        headers[AUDIO_TRUNCATED_HEADER] = "true"
        yield* Effect.logWarning("Speech output hit the frame limit and was cut.").pipe(
          Effect.annotateLogs({
            event: "speech.output_truncated",
            category: "runtime",
            runtime: "tts",
            request_id: t.requestId,
            model_id: lease.modelId,
            frames: SPEECH_MAX_FRAMES,
            input_chars: [...req.input].length
          })
        )
      }
      const answer = writeSpeech(req, pcm, headers)
      yield* t.finish("completed", 200, "")
      return answer
    })
  )
