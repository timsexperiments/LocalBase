// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Speech recognition: POST /v1/audio/transcriptions and /translations
 * (internal/gateway/infer/audio.go), the TS transcription contract: a multipart form, whisper.cpp
 * behind it.
 */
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
import { MultipartWriter } from "./form.ts"
import { backendCall, backendGone, cancelled, goJSON, memoryInterrupted, readLimited, runtimeError } from "./relay.ts"
import { Inference } from "./telemetry.ts"
import { trimWhitespace, isObj, type Obj } from "./validate.ts"

const TRANSCRIPTION_FORMATS = ["json", "text", "srt", "verbose_json", "vtt"]

/** whisper-server gets ten minutes for one request. */
const sttFetch = makeFetch(10 * 60_000)

const decoder = new TextDecoder()

/** normalizeTranscriptText collapses white space runs (Go's \s: ASCII space, \t, \n, \f, \r) and trims. */
export const normalizeTranscriptText = (s: string): string => trimWhitespace(s.replace(/[\t\n\f\r ]+/g, " "))

/** A JSON answer with an error member, where text was asked for. */
const looksLikeBackendError = (contentType: string, body: string): boolean => {
  if (!contentType.includes("json")) return false
  const t = body.replace(/^[ \t\r\n]+/, "")
  if (t === "" || t[0] !== "{") return false
  try {
    const m: unknown = JSON.parse(t)
    return isObj(m) && Object.hasOwn(m, "error")
  } catch {
    return false
  }
}

/** validTranscription mirrors transcriptionResponseSchema: text, and segments with numeric ids and string text. */
export const validTranscription = (d: Obj): boolean => {
  if (typeof d["text"] !== "string") return false
  if (Object.hasOwn(d, "segments")) {
    const list = d["segments"]
    if (!Array.isArray(list)) return false
    for (const s of list) {
      if (!isObj(s) || typeof s["id"] !== "number" || typeof s["text"] !== "string") return false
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
export const transcription = (h: Handler) =>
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
      if (model !== undefined && trimWhitespace(model) === "") issues.push("model: model must not be empty")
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
      if (temp !== undefined && trimWhitespace(temp) !== "") {
        const t = goParseFloat(trimWhitespace(temp))
        if (t === undefined) issues.push("temperature: Invalid input: expected number, received NaN")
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

      // Forward the validated fields; whisper-server has one /inference endpoint, and translation is a flag.
      const mw = new MultipartWriter()
      for (const name of ["language", "prompt", "response_format", "temperature"]) {
        const v = form.get(name) ?? []
        if (v.length === 1) mw.writeField(name, v[0]!.value)
      }
      for (const name of ["include[]", "timestamp_granularities[]"]) {
        for (const v of form.get(name) ?? []) mw.writeField(name, v.value)
      }
      if (model !== undefined && model !== "") mw.writeField("model", model)
      if (pathOf(request.url).endsWith("/translations")) mw.writeField("translate", "true")
      const f = file[0]!
      mw.writeFile("file", f.filename, f.file)
      const out = mw.close()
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
        backendCall(
          h,
          t,
          lease.baseUrl + "/inference",
          { headers: { "content-type": mw.contentType() }, body: out },
          ac.signal,
          sttFetch
        )
      )
      if (sent._tag === "Failure") {
        if (yield* clientGone) return yield* gone
        if (lease.interrupted()) return yield* Effect.flip(memoryInterrupted(t))
        return yield* Effect.flip(backendGone(t, "STT"))
      }
      const resp = sent.success
      t.upstreamStatus = resp.status
      const read = yield* Effect.result(readLimited(resp, (64 << 20) - 1))
      const okStatus = resp.status >= 200 && resp.status <= 299
      if ((read._tag === "Failure" || !okStatus) && lease.interrupted()) return yield* Effect.flip(memoryInterrupted(t))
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
      if (!isObj(data) || !validTranscription(data)) {
        yield* t.finish("error", 502, "response_validation")
        return yield* ApiError.upstreamFailure("The upstream service returned an invalid response.")
      }
      const answer = goJSON(resp.status, normalizeTranscriptionJSON(data, format))
      yield* t.finish("completed", resp.status, "")
      return answer
    })
  )

/**
 * Go's underscoreOK: underscores only between digits, or between a base prefix and a digit.
 */
const underscoreOK = (text: string): boolean => {
  let t = text
  if (t[0] === "+" || t[0] === "-") t = t.slice(1)
  let saw = "^"
  let i = 0
  let hex = false
  if (t.length >= 2 && t[0] === "0" && "bBoOxX".includes(t[1] ?? "")) {
    i = 2
    saw = "0"
    hex = t[1] === "x" || t[1] === "X"
  }
  for (; i < t.length; i++) {
    const c = t[i] ?? ""
    if ((c >= "0" && c <= "9") || (hex && /^[a-fA-F]$/.test(c))) {
      saw = "0"
      continue
    }
    if (c === "_") {
      if (saw !== "0") return false
      saw = "_"
      continue
    }
    if (saw === "_") return false
    saw = "!"
  }
  return saw !== "_"
}

/** m·2^e as the nearest float64 (ties to even), including the subnormal range; Infinity past the largest. */
const scaleBinary = (m: bigint, e: number): number => {
  if (m === 0n) return 0
  const bits = m.toString(2).length
  const top = e + bits - 1
  if (top > 1023) return Infinity
  if (top < -1075) return 0 // under half the smallest subnormal
  const keep = top >= -1022 ? 53 : Math.max(0, 53 - (-1022 - top))
  let shift = bits - keep
  let r = m
  if (shift > 0) {
    const big = BigInt(shift)
    const q = m >> big
    const rem = m - (q << big)
    const half = 1n << (big - 1n)
    r = rem > half || (rem === half && (q & 1n) === 1n) ? q + 1n : q
  } else shift = 0
  let x = Number(r)
  let k = e + shift
  while (k < -1000) {
    x *= 2 ** -1000
    k += 1000
  }
  return x * 2 ** k
}

const DECIMAL_FLOAT = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/
const HEX_FLOAT = /^([+-]?)0[xX]([0-9a-fA-F]+\.?[0-9a-fA-F]*|\.[0-9a-fA-F]+)[pP]([+-]?\d+)$/

/**
 * strconv.ParseFloat(s, 64) for a form field: undefined where Go returns an error. "Inf",
 * "Infinity" (signed) and "NaN" parse; underscores between digits and hexadecimal floats
 * ("0x1p-2") are accepted; a value out of range ("1e400") is an error, as Go's ErrRange is.
 */
export const goParseFloat = (text: string): number | undefined => {
  if (/^[+-]?(inf|infinity)$/i.test(text)) return text.startsWith("-") ? -Infinity : Infinity
  if (/^nan$/i.test(text)) return NaN
  if (text.includes("_") && !underscoreOK(text)) return undefined
  const t = text.replaceAll("_", "")
  let v: number
  const hex = HEX_FLOAT.exec(t)
  if (hex !== null) {
    const [whole = "", frac = ""] = (hex[2] ?? "").split(".")
    const m = BigInt("0x" + (whole + frac || "0"))
    const exp = Number(hex[3])
    const mag = scaleBinary(m, Number.isFinite(exp) ? exp - 4 * frac.length : Infinity)
    v = hex[1] === "-" ? -mag : mag
  } else if (DECIMAL_FLOAT.test(t)) v = Number(t)
  else return undefined
  return Number.isFinite(v) ? v : undefined
}
