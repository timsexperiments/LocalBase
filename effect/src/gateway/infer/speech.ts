// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Speech generation: POST /v1/audio/speech (internal/gateway/infer/speech.go), the TS contract.
 * tts-server streams raw PCM16 from /v1/generate; CrispASR answers its own /v1/audio/speech. The
 * gateway returns WAV or PCM, or streams them as audio or server-sent events.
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
import { MAX_REQUEST_BYTES, readBounded } from "../httpx/json.ts"
import { HttpServerRequest } from "effect/http"
import { CurrentRequestId, clientGone, type Handler, leased, type ServiceLease } from "./handler.ts"
import { backendCall, backendGone, cancelled, memoryInterrupted, readLimited, runtimeError } from "./relay.ts"
import { Inference } from "./telemetry.ts"
import { trimWhitespace, MAX_LISTED_KEYS, shortKey } from "./validate.ts"

export const SPEECH_MAX_INPUT_CHARS = 256
export const SPEECH_MAX_PCM_BYTES = SPEECH_MAX_FRAMES * 1920 * 2
export const SPEECH_PCM_TYPE = "audio/pcm;rate=24000;channels=1;encoding=s16le"
export const SPEECH_TIMEOUT_MS = 120_000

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

const runeCount = (s: string): number => {
  let n = 0
  for (const _ of s) n++
  return n
}

/** jsonKind names a JSON value's type as zod reports it. */
export const jsonKind = (text: string): string => {
  const t = text.trim()
  if (t === "") return "undefined"
  switch (t[0]) {
    case "[":
      return "array"
    case '"':
      return "string"
    case "t":
    case "f":
      return "boolean"
    case "n":
      return "null"
  }
  return "number"
}

/** The top-level members of a JSON object, or undefined for anything else. */
const members = (text: string): Array<[string, unknown]> | undefined => {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined
  // JSON.parse keeps the last of duplicate keys, as Go's map does.
  return Object.entries(v)
}

/**
 * validateSpeech applies the TS zod schema: strict keys, input 1-256 code points, a built-in voice
 * or a custom voice id, wav|pcm, audio|sse, speed 1.
 */
export const validateSpeech = (
  text: string
): { readonly req: SpeechRequest | undefined; readonly issues: Array<string>; readonly param: string | undefined } => {
  const raw = members(text)
  if (raw === undefined)
    return {
      req: undefined,
      issues: [": Invalid input: expected object, received " + jsonKind(text)],
      param: undefined
    }
  const values = new Map(raw)
  const issues: Array<string> = []
  let param: string | undefined
  const str = (k: string): string | undefined => {
    if (!values.has(k)) return undefined
    const v = values.get(k)
    // json.Unmarshal of null into a string leaves it empty.
    if (v === null) return ""
    if (typeof v !== "string") {
      issues.push(`${k}: Invalid input: expected string`)
      return ""
    }
    return v
  }
  const req: SpeechRequest = { model: "", input: "", voice: "", responseFormat: "wav", streamFormat: "" }
  const m = str("model")
  if (m === undefined) issues.push("model: Invalid input: expected string, received undefined")
  else if (trimWhitespace(m) === "") issues.push("model: model must not be empty")
  else req.model = m
  const input = str("input")
  if (input === undefined) issues.push("input: Invalid input: expected string, received undefined")
  else {
    const n = runeCount(input)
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
  // The raw text of speed must be exactly 1 (Go compares json.RawMessage).
  if (values.has("speed") && rawMember(text, "speed") !== "1") issues.push("speed: speed must be 1")
  if (values.has("instructions")) issues.push("instructions: instructions are not supported")
  let unknown = 0
  for (const [k] of raw) {
    if (!["model", "input", "voice", "response_format", "stream_format", "speed", "instructions"].includes(k)) {
      if (++unknown <= MAX_LISTED_KEYS) issues.push(`: Unrecognized key: "${shortKey(k)}"`)
    }
  }
  if (unknown > MAX_LISTED_KEYS) issues.push("and more")
  return { req, issues, param }
}

/** The raw text of the last top-level member named key (json.RawMessage, trimmed). */
const rawMember = (text: string, key: string): string => {
  let found = ""
  let i = text.indexOf("{") + 1
  const skipSpace = () => {
    while (i < text.length && " \t\r\n".includes(text[i] ?? "")) i++
  }
  const valueEnd = (start: number): number => {
    let depth = 0
    let inString = false
    for (let j = start; j < text.length; j++) {
      const ch = text[j]
      if (inString) {
        if (ch === "\\") j++
        else if (ch === '"') {
          inString = false
          if (depth === 0) return j + 1
        }
      } else if (ch === '"') inString = true
      else if (ch === "{" || ch === "[") depth++
      else if (ch === "}" || ch === "]") {
        if (depth === 0) return j
        depth--
        if (depth === 0) return j + 1
      } else if (ch === "," && depth === 0) return j
    }
    return text.length
  }
  for (;;) {
    skipSpace()
    if (text[i] !== '"') return found
    const keyEnd = valueEnd(i)
    const k = JSON.parse(text.slice(i, keyEnd)) as string // a JSON string
    i = keyEnd
    skipSpace()
    i++ // ':'
    skipSpace()
    const end = valueEnd(i)
    if (k === key) found = text.slice(i, end).trim()
    i = end
    skipSpace()
    if (text[i] === ",") i++
  }
}

/** ttsVoiceAllowed is the TS catalog rule: llama-tts models take default, custom voices and their reference voices. */
export const ttsVoiceAllowed = (rt: TTSRuntime | undefined, voice: string): boolean => {
  if (rt === undefined) return false
  if (rt.kind === "llama-tts") {
    if (voice === "default" || CUSTOM_VOICE.test(voice)) return true
    return rt.referenceVoices.some((v) => v.name === voice)
  }
  return rt.voices.some((v) => v.name === voice)
}

/** wavHeader is the 44-byte PCM16 mono 24 kHz header (size -1: streaming). */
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
 * wavSamples returns the data chunk of a 24 kHz mono 16-bit PCM WAV, undefined for anything else.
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

/** writeSpeech: the answer for the request's format and streaming. */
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
      // Go marshals a map[string]string: its keys sorted, so audio comes before type.
      const event = (v: Record<string, string>) =>
        `data: ${JSON.stringify(Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))))}\n\n`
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

/** generateSpeech returns PCM16 mono 24 kHz samples. */
const generateSpeech = (h: Handler, lease: ServiceLease, req: SpeechRequest, t: Inference, signal: AbortSignal) =>
  Effect.gen(function* () {
    const target = lease.target
    const call = (path: string, body: string) =>
      backendCall(
        h,
        t,
        lease.baseUrl + path,
        { headers: { "content-type": "application/json" }, body },
        signal,
        speechFetch
      ).pipe(
        Effect.tap((r) => Effect.sync(() => (t.upstreamStatus = r.status))),
        Effect.mapError(gone)
      )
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
        const resp = yield* call("/v1/audio/speech", JSON.stringify(sortKeys(payload)))
        const wav = yield* readLimited(resp, SPEECH_MAX_PCM_BYTES * 4 + (1 << 20)).pipe(Effect.mapError(gone))
        if (resp.status !== 200) return yield* upstream(`Speech runtime rejected the request (HTTP ${resp.status}).`)
        const pcm = wavSamples(wav.subarray(0, SPEECH_MAX_PCM_BYTES * 4 + (1 << 20)))
        if (pcm === undefined || pcm.length === 0 || pcm.length % 2 !== 0) {
          return yield* upstream("Speech runtime returned an unexpected audio format.")
        }
        return pcm
      }
      case "tts-server/v1": {
        const body = JSON.stringify({ input: req.input, voice: req.voice })
        const busyFor =
          h.opts.speechBusyForMs !== undefined && h.opts.speechBusyForMs > 0
            ? h.opts.speechBusyForMs
            : SPEECH_TIMEOUT_MS
        const busyUntil = Date.now() + busyFor
        for (;;) {
          const resp = yield* call("/v1/generate", body)
          if (resp.status === 503) {
            // A cancelled generation finishes its window before the slot frees.
            yield* Effect.promise(() => resp.body?.cancel() ?? Promise.resolve())
            if (Date.now() > busyUntil)
              return yield* new SpeechFailure({ kind: "busy", message: "the speech backend stayed busy" })
            yield* Effect.sleep(100)
            continue
          }
          if (resp.status !== 200) return yield* upstream(`Speech runtime rejected the request (HTTP ${resp.status}).`)
          if (
            resp.headers.get("x-audio-format") !== "s16le" ||
            resp.headers.get("x-sample-rate") !== String(SPEECH_SAMPLE_RATE)
          ) {
            return yield* upstream("Speech runtime returned an unexpected audio format.")
          }
          const pcm = yield* readLimited(resp, SPEECH_MAX_PCM_BYTES).pipe(Effect.mapError(gone))
          if (pcm.length > SPEECH_MAX_PCM_BYTES) return yield* upstream("Speech output exceeds the native frame limit.")
          if (pcm.length === 0 || pcm.length % (1920 * 2) !== 0) {
            return yield* upstream("Speech runtime returned audio that is not a whole number of frames.")
          }
          return pcm
        }
      }
    }
    return yield* upstream(`${target.backend.name} does not generate speech in this LocalBase build`)
  })

/** json.Marshal of a map: keys sorted. */
const sortKeys = (o: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))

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
      const text = utf8Text(raw)
      try {
        JSON.parse(text)
      } catch {
        return yield* ApiError.invalidJson()
      }
      const v = validateSpeech(text)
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
      yield* t.begin(request.method)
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
            yield* t.finish("error", 400, "")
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
            yield* t.finish("error", 503, "")
            return yield* ApiError.serviceUnavailable("TTS")
          default:
            yield* t.finish("error", 502, "")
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
            input_chars: runeCount(req.input)
          })
        )
      }
      const answer = writeSpeech(req, pcm, headers)
      yield* t.finish("completed", 200, "")
      return answer
    })
  )
