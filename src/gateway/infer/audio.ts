// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** POST /v1/audio/transcriptions and /translations: a multipart form, whisper.cpp behind it. */
import { Effect, Scope } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { makeFetch } from "../../localhttp/localhttp.ts"
import { ModelNotFoundError, NotConfiguredError } from "../../runtime/errors.ts"
import * as ApiError from "../httpx/errors.ts"
import * as hooks from "../httpx/hooks.ts"
import { MAX_REQUEST_BYTES, readBounded } from "../httpx/json.ts"
import { readMultipart } from "../httpx/multipart.ts"
import { pathOf } from "../browser/paths.ts"
import { CurrentRequestId, clientGone, type Handler, leased } from "./handler.ts"
import { backendCall, backendGone, cancelled, memoryInterrupted, runtimeError } from "./relay.ts"
import { BodyTooLargeError, readBounded as readResponse } from "../../shared/body.ts"
import { Inference } from "./telemetry.ts"
import type { Obj } from "./validate.ts"
import { isObject } from "../../shared/guards.ts"

const MAX_TRANSCRIPTION_ANSWER = 64 << 20

const TRANSCRIPTION_FORMATS = ["json", "text", "srt", "verbose_json", "vtt"]

/** whisper-server gets ten minutes for one request. */
const sttFetch = makeFetch(10 * 60_000)

const decoder = new TextDecoder()

/** Collapses white space runs and trims. */
export const normalizeTranscriptText = (s: string): string => s.replace(/\s+/g, " ").trim()

/** A JSON answer with an error member, where text was asked for. */
const looksLikeBackendError = (contentType: string, body: string): boolean => {
  if (!contentType.includes("json")) return false
  const t = body.replace(/^[ \t\r\n]+/, "")
  if (t === "" || t[0] !== "{") return false
  try {
    const m: unknown = JSON.parse(t)
    return isObject(m) && Object.hasOwn(m, "error")
  } catch {
    return false
  }
}

/** Text, and segments with numeric ids and string text. */
export const validTranscription = (d: Obj): boolean => {
  if (typeof d["text"] !== "string") return false
  if (Object.hasOwn(d, "segments")) {
    const list = d["segments"]
    if (!Array.isArray(list)) return false
    for (const s of list) {
      if (!isObject(s) || typeof s["id"] !== "number" || typeof s["text"] !== "string") return false
    }
  }
  return true
}

export const normalizeTranscriptionJSON = (d: Obj, format: string): Obj => {
  const text = normalizeTranscriptText(d["text"] as string) // validated
  if (format !== "verbose_json") return { text }
  const out: Obj = { ...d, text }
  const segs = d["segments"]
  if (Array.isArray(segs)) {
    out["segments"] = segs.map((s) => {
      const m: Obj = { ...(s as Obj) } // validated: objects
      if (typeof m["seek"] !== "number") {
        m["seek"] = typeof m["start"] === "number" ? Math.trunc(m["start"] * 100 + 0.5) : 0
      }
      for (const k of ["temperature", "avg_logprob", "compression_ratio", "no_speech_prob"]) {
        if (typeof m[k] !== "number") m[k] = 0
      }
      m["text"] = normalizeTranscriptText(m["text"] as string) // validated
      return m
    })
  }
  return out
}

/** POST /v1/audio/transcriptions and /v1/audio/translations. */
export const transcription = Effect.fn("infer.transcription")((h: Handler) =>
  leased((scope) =>
    Effect.gen(function* () {
      const started = Date.now()
      const request = yield* HttpServerRequest.HttpServerRequest
      if (Number(request.headers["content-length"] ?? "NaN") > MAX_REQUEST_BYTES)
        return yield* ApiError.payloadTooLarge()
      const body = yield* readBounded(MAX_REQUEST_BYTES).pipe(
        Effect.mapError(() => ApiError.badRequest("Invalid form data payload."))
      )
      if (body.length > MAX_REQUEST_BYTES) return yield* ApiError.payloadTooLarge()
      const parsed = readMultipart(request.headers["content-type"] ?? "", body)
      if ("error" in parsed) return yield* ApiError.badRequest("Invalid form data payload.")
      const form = parsed.form
      const issues: Array<string> = []
      let param: string | undefined
      const single = (name: string): string | undefined => {
        const v = form.get(name) ?? []
        const first = v[0]
        if (first === undefined) return undefined
        if (v.length > 1 || first.isFile) {
          issues.push(`${name}: Invalid input: expected string, received ${first.isFile ? "File" : "array"}`)
          return ""
        }
        return first.value
      }
      const file = form.get("file") ?? []
      if (file.length !== 1 || !file[0]!.isFile) issues.push("file: file must be a valid File or Blob object")
      const model = single("model")
      if (model !== undefined && model.trim() === "") issues.push("model: model must not be empty")
      single("language")
      single("prompt")
      let format = "json"
      const rf = single("response_format")
      if (rf !== undefined) {
        if (!TRANSCRIPTION_FORMATS.includes(rf)) {
          issues.push(`response_format: Invalid option: expected one of "json"|"text"|"srt"|"verbose_json"|"vtt"`)
          param = "response_format"
        } else format = rf
      }
      const temp = single("temperature")
      if (temp !== undefined && temp.trim() !== "") {
        const t = Number(temp)
        if (Number.isNaN(t)) issues.push("temperature: Invalid input: expected number, received NaN")
        else if (t < 0) issues.push("temperature: Too small: expected number to be >=0")
        else if (t > 1) issues.push("temperature: Too big: expected number to be <=1")
      }
      for (const g of form.get("timestamp_granularities[]") ?? []) {
        if (g.isFile || (g.value !== "word" && g.value !== "segment")) {
          issues.push(`timestamp_granularities.0: Invalid option: expected one of "word"|"segment"`)
        }
      }
      for (const v of form.get("include[]") ?? []) {
        if (v.isFile) issues.push("include.0: Invalid input: expected string, received File")
      }
      if (issues.length > 0) return yield* ApiError.badRequest("Validation failed: " + issues.join(", "), param)
      const stt = h.opts.runtimes.stt
      if (stt === undefined) return yield* ApiError.notConfigured("STT")
      const resolved = yield* Effect.result(stt.resolve(model ?? ""))
      let id = ""
      if (resolved._tag === "Failure") {
        if (resolved.failure instanceof NotConfiguredError) return yield* ApiError.notConfigured("STT")
        if (resolved.failure instanceof ModelNotFoundError) return yield* ApiError.modelNotFound(model ?? "")
      } else id = resolved.success
      yield* hooks.queue
      const lease = yield* stt.acquire(id).pipe(Effect.catch((err) => Effect.flip(runtimeError(err, id, "STT"))))
      yield* hooks.admit
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => lease.release())
      )
      const t = new Inference({
        modality: "stt",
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

      // whisper-server has one /inference endpoint, and translation is a flag.
      const upstream = new FormData()
      for (const name of ["language", "prompt", "response_format", "temperature"]) {
        const v = form.get(name) ?? []
        if (v.length === 1) upstream.append(name, v[0]!.value)
      }
      for (const name of ["include[]", "timestamp_granularities[]"]) {
        for (const v of form.get(name) ?? []) upstream.append(name, v.value)
      }
      if (model !== undefined && model !== "") upstream.append("model", model)
      if (pathOf(request.url).endsWith("/translations")) upstream.append("translate", "true")
      const f = file[0]!
      upstream.append("file", new Blob([new Uint8Array(f.file)]), f.filename)
      const ac = new AbortController()
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => ac.abort())
      )
      const gone = Effect.gen(function* () {
        yield* t.finish("cancelled", 499, "request_aborted")
        return cancelled()
      })
      const sent = yield* Effect.result(
        backendCall(h, t, lease.baseUrl + "/inference", { headers: {}, body: upstream }, ac.signal, sttFetch)
      )
      if (sent._tag === "Failure") {
        if (yield* clientGone) return yield* gone
        if (lease.interrupted()) return yield* Effect.flip(memoryInterrupted(t))
        return yield* Effect.flip(backendGone(t, "STT"))
      }
      const resp = sent.success
      t.upstreamStatus = resp.status
      const read = yield* Effect.result(readResponse(resp, MAX_TRANSCRIPTION_ANSWER))
      const okStatus = resp.status >= 200 && resp.status <= 299
      if ((read._tag === "Failure" || !okStatus) && lease.interrupted()) return yield* Effect.flip(memoryInterrupted(t))
      if (read._tag === "Failure" && read.failure instanceof BodyTooLargeError) {
        yield* t.finish("error", 502, "response_size_limit")
        return yield* ApiError.upstreamFailure("The upstream service returned a response that is too large.")
      }
      if (read._tag === "Failure") {
        if (yield* clientGone) return yield* gone
        return yield* Effect.flip(backendGone(t, "STT"))
      }
      if (!okStatus) {
        yield* t.finish("error", 502, "")
        return yield* ApiError.upstreamFailure(`The upstream service failed with HTTP ${resp.status}.`)
      }
      const raw = decoder.decode(read.success)
      if (format === "text" || format === "srt" || format === "vtt") {
        if (looksLikeBackendError(resp.headers.get("content-type") ?? "", raw)) {
          yield* t.finish("error", 502, "response_validation")
          return yield* ApiError.upstreamFailure("The upstream service returned an invalid response.")
        }
        const text = format === "text" ? normalizeTranscriptText(raw) : raw
        const answer = HttpServerResponse.text(text, { status: resp.status, contentType: "text/plain; charset=utf-8" })
        yield* t.finish("completed", resp.status, "")
        return answer
      }
      let data: unknown
      try {
        data = JSON.parse(raw)
      } catch {
        data = undefined
      }
      if (!isObject(data) || !validTranscription(data)) {
        yield* t.finish("error", 502, "response_validation")
        return yield* ApiError.upstreamFailure("The upstream service returned an invalid response.")
      }
      const answer = ApiError.json(resp.status, normalizeTranscriptionJSON(data, format))
      yield* t.finish("completed", resp.status, "")
      return answer
    })
  )
)
