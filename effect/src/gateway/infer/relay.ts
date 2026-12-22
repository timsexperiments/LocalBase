// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The relay (internal/gateway/infer/relay.go): posts a request to a backend and answers with what
 * it says, event streams event by event, JSON after checking its shape, errors normalized.
 */
import { ResponseOutput, type ToolNames } from "./responses.ts"
import { Data, Effect, Queue, Scope, Stream } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { makeFetch } from "../../localhttp/localhttp.ts"
import { sizeText } from "../../memory/gib.ts"
import * as JsonCodec from "../../models/json.ts"
import { marshalSorted } from "../../obs/json.ts"
import { inject, RunSpan } from "../../otlp/trace.ts"
import { memoryEmergency } from "../../runtime/errors.ts"
import { runtimeApiError } from "../../runtime/events.ts"
import { outcome as schemaOutcome, type JsonObject } from "../../structuredoutput/schema.ts"
import * as ApiError from "../httpx/errors.ts"
import { CurrentRecorder } from "../httpx/recorder.ts"
import { clientGone, type Handler, type Reply, Streamed } from "./handler.ts"
import { annotateImageSeeds } from "./imageseed.ts"
import { bodyRead, firstObject, normalizeReasoning, relaySSE, SSE_EVENT_LIMIT } from "./sse.ts"
import type { Inference } from "./telemetry.ts"
import { byteSort, isObj, isString, number, type Obj } from "./validate.ts"

/** The backend for gateway-to-backend calls: no proxy, no redirect (Go's proxyClient has no proxy). */
const proxyFetch = makeFetch(0)

/** A JSON answer as httpx.JSON writes a map: keys sorted, `<>&` escaped, a trailing newline. */
export const goJSON = (status: number, v: unknown, headers: Readonly<Record<string, string>> = {}) =>
  HttpServerResponse.text(marshalSorted(v) + "\n", { status, headers, contentType: "application/json" })

/** Status 499 for a client that went away, with no body. */
export const cancelled = () => ApiError.toResponse(ApiError.clientClosed())

/** httpx.RuntimeError: the answer to a runtime failure, noting the model for usage. */
export const runtimeError = (err: unknown, model: string, service: string): Effect.Effect<ApiError.ApiError> =>
  Effect.map(CurrentRecorder, (rec) => {
    if (rec !== undefined && model !== "") rec.usage.model = model
    return runtimeApiError(err, model, service)
  })

export type InferKind = "chat" | "embeddings" | "decision" | "image"

export interface InferOpts {
  readonly project?: ((body: Obj) => Obj | undefined) | undefined
  readonly responses?: ToolNames | undefined
  readonly kind: InferKind
  /** Of the backend request (default application/json). */
  readonly contentType?: string | undefined
  readonly streaming?: boolean | undefined
  readonly schema?: JsonObject | undefined
  /** Whether the runtime was stopped for a memory emergency mid-request. */
  readonly interrupted?: (() => boolean) | undefined
  /** An image request's seed, the fallback for data[i].seed. */
  readonly imageSeed?: number | undefined
}

/** A backend call that failed before its answer: unreachable, or the connection closed. */
export class BackendCallFailed extends Data.TaggedError("BackendCallFailed")<{}> {}

/**
 * backendCall: sends the backend request inside a `localbase.backend.inference` client span,
 * carrying its trace context. Without an exporter the caller's own trace context is passed through.
 * The response is returned once its headers are in; abort ends the call.
 */
export const backendCall = (
  h: Handler,
  t: Inference,
  url: string,
  init: { readonly method?: string; readonly headers: Record<string, string>; readonly body: string | Uint8Array },
  signal: AbortSignal,
  fetchImpl: typeof globalThis.fetch = proxyFetch
): Effect.Effect<Response, BackendCallFailed, HttpServerRequest.HttpServerRequest> =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const headers: Record<string, string> = { ...init.headers }
    const call = (h2: Record<string, string>) =>
      Effect.tryPromise({
        try: () =>
          fetchImpl(url, {
            method: init.method ?? "POST",
            headers: h2,
            body: init.body,
            signal
          }),
        catch: () => new BackendCallFailed()
      })
    if (!h.opts.otel) {
      for (const name of ["traceparent", "tracestate"]) {
        const v = request.headers[name]
        if (v !== undefined && v !== "") headers[name] = v
      }
      return yield* call(headers)
    }
    const parent = t.span
    return yield* Effect.useSpan(
      "localbase.backend.inference",
      {
        kind: "client",
        attributes: { "server.address": new URL(url).hostname, "http.request.method": request.method },
        ...(parent !== undefined ? { parent } : {})
      },
      (span) =>
        Effect.gen(function* () {
          Object.assign(headers, inject(span))
          const r = yield* Effect.result(call(headers))
          if (r._tag === "Failure") {
            if (span instanceof RunSpan) {
              span.recordException("Error", "The upstream service could not be reached.")
              span.setError("The upstream service could not be reached.")
            }
            return yield* r.failure
          }
          span.attribute("http.response.status_code", r.success.status)
          if (r.success.status >= 500 && span instanceof RunSpan) span.setError("Upstream returned a server error.")
          return r.success
        })
    )
  })

/** Up to limit+1 bytes of a response body (io.LimitReader(limit+1)); fails when the read does. */
export const readLimited = (resp: Response, limit: number): Effect.Effect<Uint8Array, BackendCallFailed> =>
  Effect.tryPromise({
    try: async () => {
      const body = resp.body
      if (body === null) return new Uint8Array(0)
      const reader = body.getReader()
      const chunks: Array<Uint8Array> = []
      let size = 0
      try {
        while (size <= limit) {
          const { done, value } = await reader.read()
          if (done) break
          const part = value.subarray(0, limit + 1 - size)
          chunks.push(part)
          size += part.length
        }
      } finally {
        if (size > limit) void reader.cancel().catch(() => {})
        reader.releaseLock()
      }
      return Buffer.concat(chunks, size)
    },
    catch: () => new BackendCallFailed()
  })

/** The answer to a request whose runtime was stopped because memory turned critical: 503 with Retry-After. */
export const memoryInterrupted = (t: Inference): Effect.Effect<ApiError.ApiError> =>
  Effect.as(t.finish("error", 503, "memory_emergency"), runtimeApiError(memoryEmergency(), "", "Inference"))

/**
 * backendGone: a backend that could not be reached or closed the connection before its answer was
 * complete. A crash is transient and the next request starts it again, so this is 503 with
 * Retry-After, not a 502.
 */
export const backendGone = (t: Inference, service: string): Effect.Effect<ApiError.ApiError> =>
  Effect.as(t.finish("error", 503, ""), ApiError.serviceUnavailable(service))

/** relayService names the runtime behind a relayed request in its 503. */
const relayService = (kind: InferKind) => (kind === "image" ? "Image" : "LLM")

const isSSE = (contentType: string) => (contentType.split(";", 1)[0] ?? "").trim().toLowerCase() === "text/event-stream"

const decoder = new TextDecoder()

/**
 * relay: posts body to the backend and answers with its response. The scope holds the backend
 * call: closing it (the client went away, a stream ended) ends the call; the backend stays up.
 */
export const relay = (
  h: Handler,
  scope: Scope.Closeable,
  url: string,
  body: string | Uint8Array,
  modelId: string,
  o: InferOpts,
  t: Inference
): Effect.Effect<Reply, ApiError.ApiError, HttpServerRequest.HttpServerRequest> =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    yield* t.begin(request.method)
    // However the request ends without an answer, the inference ends as cancelled.
    yield* Scope.addFinalizer(scope, t.finish("cancelled", 499, "request_aborted"))
    const ac = new AbortController()
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => ac.abort())
    )
    const gone = Effect.gen(function* () {
      yield* t.finish("cancelled", 499, "request_aborted")
      return cancelled()
    })
    const failedCall = Effect.gen(function* () {
      if (yield* clientGone) return yield* gone
      if (o.interrupted?.() === true) return yield* Effect.flip(memoryInterrupted(t))
      return yield* Effect.flip(backendGone(t, relayService(o.kind)))
    })

    const sent = yield* Effect.result(
      backendCall(h, t, url, { headers: { "content-type": o.contentType ?? "application/json" }, body }, ac.signal)
    )
    if (sent._tag === "Failure") return yield* failedCall
    const resp = sent.success
    t.upstreamStatus = resp.status
    const ok = resp.status >= 200 && resp.status < 300
    const contentType = resp.headers.get("content-type") ?? ""
    if (ok && o.responses && Boolean(o.streaming) !== isSSE(contentType)) {
      yield* t.finish("error", resp.status, "response_validation")
      return yield* ApiError.upstreamFailure("Backend returned an unexpected stream format.")
    }
    if (ok && isSSE(contentType) && o.kind === "chat") {
      const headers: Record<string, string> = { "content-type": contentType }
      const cache = resp.headers.get("cache-control")
      if (cache !== null && cache !== "") headers["cache-control"] = cache
      const read = bodyRead(resp.body, h.idleLimitMs(), () => ac.abort())
      const stream = Stream.callback<Uint8Array>(
        (queue) => {
          const encoder = new TextEncoder()
          // false once the client's side of the stream is done: relaySSE ends with response_cancelled.
          const adapter = o.responses ? new ResponseOutput(modelId, h.bodyLimit(), o.responses) : undefined
          const write = (s: string) => {
            if (!adapter) return Queue.offer(queue, encoder.encode(s))
            const data = adapter.encode(s)
            return Queue.offer(queue, encoder.encode(data)).pipe(Effect.map((accepted) => accepted && !adapter.failed))
          }
          return relaySSE(read, write, {
            modelId,
            observe: (obj) => t.observe(obj),
            interrupted: o.interrupted,
            eventLimit: SSE_EVENT_LIMIT,
            idleLimitMs: h.idleLimitMs()
          }).pipe(
            Effect.flatMap((r) =>
              adapter?.failed && r.outcome !== "error"
                ? t.finish("error", resp.status, "response_validation")
                : t.finish(r.outcome, resp.status, r.source)
            ),
            Effect.andThen(Queue.end(queue)),
            // A client that leaves mid-stream (interrupted here) is answered by the scope's finalizer.
            Effect.onInterrupt(() => t.finish("cancelled", resp.status, "request_aborted"))
          )
        },
        { bufferSize: 16 }
      )
      return new Streamed(stream, resp.status, headers)
    }
    const limit = h.bodyLimit()
    const read = yield* Effect.result(readLimited(resp, limit))
    if (read._tag === "Failure") return yield* failedCall
    const raw = read.success
    if (!ok && o.interrupted?.() === true) return yield* Effect.flip(memoryInterrupted(t))
    if (raw.length > limit) {
      // said as it is, not as the malformed JSON a cut answer would be
      yield* t.finish("error", 502, "response_size_limit")
      return yield* ApiError.upstreamFailure(`The upstream service returned a response larger than ${sizeText(limit)}.`)
    }
    const text = decoder.decode(raw)
    if (!ok) {
      const answer = relayUpstreamError(resp.status, text, o.kind)
      yield* t.finish("error", answer.status, "")
      return answer
    }
    const obj = firstObject(text)
    if (obj === undefined) {
      yield* t.finish("error", 502, "response_validation")
      return yield* ApiError.upstreamFailure("The upstream service returned malformed JSON.")
    }
    if (!validResponse(o.kind, obj)) {
      yield* t.finish("error", 502, "response_validation")
      return yield* ApiError.upstreamFailure("The upstream service returned an invalid response.")
    }
    if (o.schema !== undefined) {
      const outcome = schemaOutcome(obj, o.schema)
      t.schemaValidation = outcome
      t.schemaSkipReasons = skipReasons(obj)
      if (outcome === "failed") {
        yield* t.finish("error", 502, "response_validation")
        return yield* new ApiError.ApiError({
          status: 502,
          type: "server_error",
          code: "structured_output_validation_failed",
          message: "The backend returned a completed response that did not match the requested JSON Schema."
        })
      }
    }
    if (o.kind === "decision") {
      const u = obj["usage"]
      if (isObj(u)) {
        const inTokens = number(u["input_tokens"]) ?? 0
        const outTokens = number(u["output_tokens"]) ?? 0
        t.observe({
          usage: { prompt_tokens: inTokens, completion_tokens: outTokens, total_tokens: inTokens + outTokens }
        })
      }
    } else t.observe(obj)
    if (o.kind === "chat") {
      const choices = obj["choices"]
      if (Array.isArray(choices)) {
        for (const c of choices) if (isObj(c) && isObj(c["message"])) normalizeReasoning(c["message"])
      }
    }
    if (Object.hasOwn(obj, "model")) obj["model"] = modelId // the public id, not the backend's file path
    if (o.kind === "image") annotateImageSeeds(obj, o.imageSeed)
    const timing = t.serverTiming()
    const output = o.responses
      ? new ResponseOutput(modelId, limit, o.responses).json(obj)
      : o.project
        ? o.project(obj)
        : obj
    if (!output) {
      yield* t.finish("error", resp.status, "response_validation")
      return yield* ApiError.upstreamFailure("Invalid upstream response item.")
    }
    const response = goJSON(resp.status, output, timing !== "" ? { "server-timing": timing } : {})
    yield* t.finish("completed", resp.status, "")
    return response
  })

/** Why a structured-output check was skipped, sorted and joined. */
export const skipReasons = (obj: Obj): string => {
  const set = new Set<string>()
  const choices = obj["choices"]
  for (const c of Array.isArray(choices) ? choices : []) {
    const ch = isObj(c) ? c : undefined
    const msg = isObj(ch?.["message"]) ? (ch["message"] as Obj) : undefined
    const calls = msg?.["tool_calls"]
    const fr = ch?.["finish_reason"]
    if (msg?.["refusal"] !== undefined && msg["refusal"] !== null) set.add("refusal")
    else if (Array.isArray(calls) && calls.length > 0) set.add("tool_calls")
    else if (fr === "length") set.add("truncation")
    else if (fr === "content_filter") set.add("content_filter")
    else if (fr !== "stop") set.add("non_completed")
  }
  return byteSort([...set]).join(",")
}

const isNum = (v: unknown) => number(v) !== undefined

/** validResponse: the shape TS validates with its response schemas. */
export const validResponse = (kind: InferKind, obj: Obj): boolean => {
  switch (kind) {
    case "chat": {
      if (!isString(obj["id"]) || !isString(obj["object"]) || !isNum(obj["created"]) || !isString(obj["model"])) {
        return false
      }
      const choices = obj["choices"]
      if (!Array.isArray(choices)) return false
      return choices.every(
        (c) => isObj(c) && isNum(c["index"]) && isObj(c["message"]) && c["message"]["role"] === "assistant"
      )
    }
    case "embeddings": {
      const data = obj["data"]
      if (!Array.isArray(data) || !isString(obj["object"]) || !isString(obj["model"])) return false
      for (const d of data) {
        if (!isObj(d) || !isString(d["object"]) || !isNum(d["index"])) return false
        const vec = d["embedding"]
        if (!Array.isArray(vec) || !vec.every(isNum)) return false
      }
      const u = obj["usage"]
      return isObj(u) && isNum(u["prompt_tokens"]) && isNum(u["total_tokens"])
    }
    case "image": {
      const data = obj["data"]
      if (!Array.isArray(data) || !isNum(obj["created"])) return false
      for (const d of data) {
        if (!isObj(d) || !isString(d["b64_json"])) return false
        if (Object.hasOwn(d, "revised_prompt") && !isString(d["revised_prompt"])) return false
      }
      return true
    }
    case "decision": {
      if (!isString(obj["model"])) return false
      const answers = obj["answers"]
      if (!isObj(answers)) return false
      for (const a of Object.values(answers)) {
        if (!isObj(a)) return false
        switch (a["type"]) {
          case "choice":
            if (!isString(a["choice"]) || !isObj(a["probabilities"]) || !isNum(a["confidence"])) return false
            break
          case "score":
            if (!isNum(a["score"]) || !isObj(a["legend"]) || !isObj(a["probabilities"]) || !isNum(a["confidence"])) {
              return false
            }
            break
          case "noul":
            if (!isNum(a["noul"])) return false
            break
          default:
            return false
        }
      }
      const u = obj["usage"]
      return isObj(u) && isNum(u["input_tokens"]) && isNum(u["output_tokens"])
    }
  }
}

// llama-server's error for an input over the physical batch size (-b/-ub): "input (27634 tokens) is
// too large to process. increase the physical batch size (current batch size: 8192)".
const BATCH_OVERFLOW = /is too large to process\b.*\bbatch size/i
const BATCH_INPUT = /input \((\d+) tokens\)/
const BATCH_LIMIT = /batch size: (\d+)/

/** groupDigits writes 27634 as 27,634. */
export const groupDigits = (n: string): string => {
  let s = n
  for (let i = s.length - 3; i > 0; i -= 3) s = s.slice(0, i) + "," + s.slice(i)
  return s
}

/** batchOverflowMessage states the limit in product words. */
export const batchOverflowMessage = (msg: string, kind: string): string => {
  const model =
    ({ decision: "this decision model", embeddings: "this embedding model" } as Record<string, string>)[kind] ??
    "this model"
  const input = BATCH_INPUT.exec(msg)
  const lim = BATCH_LIMIT.exec(msg)
  if (input === null || lim === null) {
    return `The input is larger than ${model} accepts at once. Shorten it and try again.`
  }
  return `The input is about ${groupDigits(input[1] ?? "")} tokens, but ${model} accepts up to ${groupDigits(lim[1] ?? "")}.`
}

/** inputParam is the request field that carries the input. */
export const inputParam = (kind: string): string =>
  kind === "decision" ? "state" : kind === "embeddings" ? "input" : "messages"

const anyField = JsonCodec.field(JsonCodec.anyValue)
/** relayUpstreamError's struct: {Error *struct{Message, Type, Param, Code any}}. */
const UPSTREAM_ERROR = JsonCodec.struct("", "struct { Error *struct {...} }", {
  error: JsonCodec.field(
    JsonCodec.ptr(
      JsonCodec.struct("", "struct { Message interface {}; ... }", {
        message: anyField,
        type: anyField,
        param: anyField,
        code: anyField
      })
    )
  )
})

/** Whether every number in v fits a float64, as Unmarshal into interface{} requires. */
const finiteNumbers = (v: JsonCodec.JValue): boolean => {
  switch (v.t) {
    case "number":
      return Number.isFinite(Number(v.text))
    case "array":
      return v.items.every(finiteNumbers)
    case "object":
      return v.entries.every(([, x]) => finiteNumbers(x))
    default:
      return true
  }
}

/**
 * relayUpstreamError normalizes an OpenAI-shaped backend error. llama-server's context overflow
 * becomes context_length_exceeded, and so does an input over its physical batch size, which it
 * reports as a 500 server_error. Returns the answer; its status is what the inference records.
 */
export const relayUpstreamError = (
  status: number,
  raw: string,
  kind: string
): HttpServerResponse.HttpServerResponse => {
  // json.Unmarshal into Go's struct: keys matched case-insensitively, a repeated "error" merged
  // into the same struct, and any value of the wrong shape (or a number past float64) a failure.
  const { value: body, err } = JsonCodec.unmarshal(raw, UPSTREAM_ERROR)
  const e = body.error
  const str = (v: JsonCodec.JValue | undefined) => (v !== undefined && v.t === "string" ? v.v : undefined)
  const message = str(e?.message)
  const type = str(e?.type)
  const fields = e === undefined ? [] : [e.message, e.type, e.param, e.code]
  if (
    status < 400 ||
    err !== undefined ||
    !fields.every(finiteNumbers) ||
    message === undefined ||
    message === "" ||
    type === undefined ||
    type === ""
  ) {
    return ApiError.toResponse(ApiError.upstreamFailure("The upstream service returned an invalid error response."))
  }
  const param = str(e?.param) ?? null
  const c = e?.code
  const code = c?.t === "string" ? c.v : c?.t === "number" ? Number(c.text) : null
  if (type === "exceed_context_size_error") {
    return ApiError.toResponse(ApiError.contextLengthExceeded(message, "messages"))
  }
  if (type === "server_error" && BATCH_OVERFLOW.test(message)) {
    return ApiError.toResponse(ApiError.contextLengthExceeded(batchOverflowMessage(message, kind), inputParam(kind)))
  }
  return ApiError.json(status, { error: { message, type, param, code } })
}
