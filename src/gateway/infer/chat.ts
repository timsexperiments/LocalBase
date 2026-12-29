// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * POST /v1/chat/completions, /v1/embeddings and /v1/systemone: the request checks, then admission
 * on the LLM runtime and the relay. The lease is held until the answer is relayed.
 */
import { translateDecisions, base64Embeddings } from "./decisions.ts"
import { asChat, type ToolNames } from "./responses.ts"
import { Effect, Result, Scope } from "effect"
import { isDecision, isEmbedding, type Spec } from "../../catalog/spec.ts"
import { environment, valueOf } from "../../conf/environment.ts"
import { contextPerSequence } from "../../memory/estimate.ts"
import { isObject } from "../../shared/guards.ts"
import { prepare } from "../../structuredoutput/schema.ts"
import type { JsonObject, StructuredOutputRejection } from "../../structuredoutput/schema.ts"
import * as ApiError from "../httpx/errors.ts"
import * as hooks from "../httpx/hooks.ts"
import { readJSON } from "../httpx/json.ts"
import { checkEngineFields, leaveOutEngineFields, prepareEngineSchema } from "./engineFields.ts"
import { CurrentRequestId, type Handler, leased } from "./handler.ts"
import { type InferKind, relay, runtimeError } from "./relay.ts"
import { Inference, logAdmissionRejection } from "./telemetry.ts"
import { ToolUse } from "../../runtime/toolUse.ts"
import { get, has, number, type Obj, validateChat, validateDecision, validateEmbeddings } from "./validate.ts"

/** Names the first field that asks for tool calling, or "". */
export const toolParam = (req: Obj): string => {
  const tools = get(req, "tools")
  if (Array.isArray(tools) && tools.length > 0) return "tools"
  if (has(req, "tool_choice") && req["tool_choice"] !== "none") return "tool_choice"
  const fns = get(req, "functions")
  if (Array.isArray(fns) && fns.length > 0) return "functions"
  if (has(req, "function_call") && req["function_call"] !== "none") return "function_call"
  const msgs = get(req, "messages")
  for (const [i, m] of (Array.isArray(msgs) ? msgs : []).entries()) {
    const msg = isObject(m) ? m : undefined
    if (get(msg, "role") === "tool") return `messages[${i}]`
    const calls = get(msg, "tool_calls")
    if (Array.isArray(calls) && calls.length > 0 && get(msg, "role") === "assistant") return `messages[${i}].tool_calls`
  }
  return ""
}

const DATA_KEYWORDS = ["enum", "const", "default", "examples"]
const SCHEMA_MAP_KEYWORDS = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]

/** Wraps an unanchored pattern in ^...$. */
export const anchorPattern = (p: string): string => {
  const start = p.startsWith("^")
  const end = p.endsWith("$") && !p.endsWith("\\$")
  if (start && end) return p
  let body = p.includes("|") ? `(?:${p})` : p
  if (!start) body = "^" + body
  if (!end) body += "$"
  return body
}

/**
 * Anchors every `pattern` string: llama.cpp rejects unanchored ones
 * while JSON Schema treats patterns as unanchored.
 */
export const anchorPatterns = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(anchorPatterns)
  if (!isObject(v)) return v
  const out: Obj = {}
  for (const [k, e] of Object.entries(v)) {
    let value: unknown
    if (k === "pattern") value = typeof e === "string" ? anchorPattern(e) : anchorPatterns(e)
    else if (DATA_KEYWORDS.includes(k)) value = e
    else if (SCHEMA_MAP_KEYWORDS.includes(k) && isObject(e)) {
      const inner: Obj = {}
      for (const [name, schema] of Object.entries(e)) define(inner, name, anchorPatterns(schema))
      value = inner
    } else value = anchorPatterns(e)
    define(out, k, value)
  }
  return out
}

/** Sets an own property, even one named __proto__. */
const define = (o: Obj, k: string, v: unknown) =>
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true })

/**
 * Removes no-op tool fields and those of a shared engine, anchors tool schema patterns for llama.cpp's grammar
 * converter, and turns a named tool_choice into "required" over that one tool.
 */
export const prepareChat = (req: Obj): void => {
  leaveOutEngineFields(req)
  const tools0 = get(req, "tools")
  if (Array.isArray(tools0) && tools0.length === 0) delete req["tools"]
  const fns = get(req, "functions")
  if (Array.isArray(fns) && fns.length === 0) delete req["functions"]
  if (has(req, "tool_choice") && (req["tool_choice"] === "none" || req["tool_choice"] === null))
    delete req["tool_choice"]
  if (has(req, "function_call") && req["function_call"] === "none") delete req["function_call"]
  const msgs = get(req, "messages")
  if (Array.isArray(msgs)) {
    for (const m of msgs) {
      if (isObject(m) && m["role"] === "assistant") {
        const calls = get(m, "tool_calls")
        if (Array.isArray(calls) && calls.length === 0) delete m["tool_calls"]
      }
    }
  }
  const raw = get(req, "tools")
  const tools = Array.isArray(raw) ? raw : []
  for (const t of tools) {
    const fn = isObject(t) ? t["function"] : undefined
    if (isObject(fn) && has(fn, "parameters")) fn["parameters"] = anchorPatterns(fn["parameters"])
  }
  const tc = get(req, "tool_choice")
  if (isObject(tc)) {
    const name = (tc["function"] as Obj)["name"] // validated: an object with a name
    const selected = tools.filter((t) => isObject(t) && isObject(t["function"]) && t["function"]["name"] === name)
    req["tools"] = selected.length > 0 ? selected : null
    req["tool_choice"] = "required"
  }
}

/** What a handler may use to finish the backend request once the model is admitted. */
export interface LeaseInfo {
  readonly spec: Spec | undefined
  readonly ctxSize: number
  readonly slots: number
}

interface InferLLMOpts {
  readonly project?: ((body: Obj) => Obj | undefined) | undefined
  readonly responses?: ToolNames | undefined
  readonly path: string
  readonly kind: InferKind
  readonly streaming?: boolean
  readonly schema?: JsonObject | undefined
  readonly prepareMs?: number | undefined
}

/** Admits the request on the LLM runtime, finishes the body, and relays the backend response. */
const inferLLM = (
  h: Handler,
  model: string,
  req: Obj,
  o: InferLLMOpts,
  finish?: (l: LeaseInfo) => Effect.Effect<void>
) =>
  leased((scope) =>
    Effect.gen(function* () {
      const started = Date.now()
      const requestId = yield* CurrentRequestId
      const llm = h.opts.runtimes.llm
      if (Result.isFailure(yield* Effect.result(llm.resolve(model)))) return yield* ApiError.modelNotFound(model)
      yield* hooks.queue
      const lease = yield* llm.acquire(model).pipe(
        Effect.catch((err) =>
          Effect.gen(function* () {
            yield* logAdmissionRejection(requestId, "llm", model, err)
            return yield* Effect.flip(runtimeError(err, model, "LLM"))
          })
        )
      )
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => lease.release())
      )
      yield* hooks.admit
      if (finish !== undefined) {
        yield* finish({ spec: lease.spec, ctxSize: lease.plan.ctxSize, slots: lease.plan.parallel.slots })
      }
      req["model"] = lease.modelId
      const body = JSON.stringify(req)
      const t = new Inference({
        modality: "llm",
        operation: o.kind,
        modelId: lease.modelId,
        spec: lease.spec,
        requestId,
        started,
        queueWaitMs: lease.waitedMs,
        active: lease.active,
        slots: lease.slots,
        waiting: lease.waiting,
        streaming: o.streaming ?? false,
        prepareMs: o.prepareMs,
        toolUse: o.kind === "chat" ? ToolUse.of(req) : undefined,
        onToolUse: llm.usedTools(lease.modelId)
      })
      if (o.schema !== undefined) t.schemaValidation = o.streaming ? "not_performed_streaming" : "not_performed"
      return yield* relay(
        h,
        scope,
        lease,
        o.path,
        body,
        {
          kind: o.kind,
          responses: o.responses,
          project: o.project,
          streaming: o.streaming,
          schema: o.schema,
          interrupted: () => lease.interrupted()
        },
        t
      )
    })
  )

const unsupported = (message: string, param: string) =>
  new ApiError.ApiError({
    status: 400,
    type: "invalid_request_error",
    code: "unsupported_model_capability",
    message,
    param
  })

/** The task an imported model is for, or the 503 of a library that couldn't be read. */
const importedTask = (h: Handler, model: string) =>
  h.opts.importedTask(model).pipe(Effect.mapError(() => ApiError.serviceUnavailable("LLM")))

/** POST /v1/chat/completions. */
export const chat = Effect.fnUntraced(function* (h: Handler, responses = false) {
  const body = yield* readJSON
  const names: ToolNames | undefined = responses ? new Map() : undefined
  const req = names ? asChat(body, names) : body
  if (typeof req === "string") return yield* ApiError.badRequest(req)
  const c = validateChat(req)
  checkEngineFields(c, req)
  if (!c.ok()) return yield* c.error()
  const model = req["model"] as string // validated
  const spec = h.opts.catalog.byId(model)
  const p = toolParam(req)
  if (p !== "" && spec !== undefined && (yield* h.capabilities(spec)).takesTools === false) {
    return yield* ApiError.toolCallingUnsupported(spec.modelId, p)
  }
  if (spec === undefined) {
    const t = yield* importedTask(h, model)
    if (t === "embeddings" || t === "decision") {
      return yield* ApiError.badRequest(`Model '${model}' is imported for ${t}, not chat.`)
    }
    // Refused only when it is known: a file without a chat template says nothing of tools until it runs.
    if (p !== "" && t !== "") {
      const caps = yield* h.importedCapabilities(model).pipe(Effect.mapError(() => ApiError.serviceUnavailable("LLM")))
      if (caps?.takesTools === false) {
        return yield* ApiError.toolCallingUnsupported(model, p)
      }
    }
  }
  if (spec?.llmRuntime !== undefined) {
    const msg = isDecision(spec)
      ? `Model '${spec.modelId}' is a decision model. Send typed questions to POST /v1/systemone instead.`
      : `Model '${spec.modelId}' supports embeddings only.`
    return yield* ApiError.badRequest(msg)
  }
  prepareChat(req)
  const prepStart = performance.now()
  const prepared = prepare(get(req, "response_format"))
  const own = prepareEngineSchema(req)
  const prepMs = Math.trunc((performance.now() - prepStart) * 1000) / 1000
  const schemaError = (r: StructuredOutputRejection, param: string) =>
    new ApiError.ApiError({ status: 400, type: "invalid_request_error", code: r.code, message: r.message, param })
  if (Result.isFailure(prepared)) return yield* schemaError(prepared.failure, "response_format.json_schema.schema")
  if (Result.isFailure(own)) return yield* schemaError(own.failure, "json_schema")
  const schema = prepared.success
  const streaming = req["stream"] === true
  const explicit = ["max_tokens", "max_completion_tokens", "n_predict"].some((field) => has(req, field))
  return yield* inferLLM(
    h,
    model,
    req,
    {
      path: "/v1/chat/completions",
      kind: "chat",
      responses: names,
      streaming,
      schema,
      prepareMs: schema !== undefined ? prepMs : undefined
    },
    (l) =>
      Effect.gen(function* () {
        if (explicit) return
        // No template-aware tokenizer here: keep the default within the resolved per-slot context.
        let limit = contextPerSequence(l.ctxSize, l.slots)
        if (l.spec?.contextWindowTokens !== undefined) limit = Math.min(limit, l.spec.contextWindowTokens)
        req["max_tokens"] = Math.min(
          yield* valueOf(environment.defaultMaxTokens),
          limit,
          h.opts.runtimes.llm.config().ctxSize
        )
      })
  )
})

/** POST /v1/embeddings. */
export const embeddings = Effect.fnUntraced(function* (h: Handler) {
  const req = yield* readJSON
  const c = validateEmbeddings(req)
  if (!c.ok()) return yield* c.error()
  const model = req["model"] as string // validated
  const spec = h.opts.catalog.byId(model)
  if (spec !== undefined && isDecision(spec)) {
    return yield* ApiError.badRequest(
      `Model '${spec.modelId}' is a decision model. Send typed questions to POST /v1/systemone instead.`
    )
  }
  if (spec === undefined) {
    const t = yield* importedTask(h, model)
    if (t !== "" && t !== "embeddings") {
      return yield* ApiError.badRequest(`Model '${model}' is imported for ${t}, not embeddings.`)
    }
  }
  // What the backend says here names its own flags and pooling types, and it would start the model first.
  if (spec !== undefined && spec.kind === "llm" && !isEmbedding(spec)) {
    return yield* unsupported(
      `Model '${model}' is a chat model and cannot produce embeddings. Choose an embedding model from GET /v1/models.`,
      "model"
    )
  }
  const dims = spec !== undefined && isEmbedding(spec) ? spec.llmRuntime?.dimensions : undefined
  if (dims !== undefined && dims !== null && has(req, "dimensions")) {
    const d = isObject(dims) ? dims : {}
    const bound = (name: string) => {
      const x = d[name]
      return typeof x === "number" ? x : 0
    }
    const min = bound("minimum")
    const max = bound("maximum")
    const n = number(req["dimensions"]) ?? 0
    if (n < min || n > max) {
      const msg =
        min === max
          ? `Model '${model}' supports ${min} dimensions.`
          : `Model '${model}' supports dimensions from ${min} through ${max}.`
      return yield* ApiError.badRequest(msg)
    }
  }
  const base64 = req.encoding_format === "base64"
  if (base64) req.encoding_format = "float"
  return yield* inferLLM(h, model, req, {
    path: "/v1/embeddings",
    kind: "embeddings",
    project: base64 ? base64Embeddings : undefined
  })
})

/** POST /v1/systemone. */
export const systemone = Effect.fnUntraced(function* (h: Handler, decisions = false) {
  const body = yield* readJSON
  const translated = decisions ? translateDecisions(body) : undefined
  if (typeof translated === "string") return yield* ApiError.badRequest(translated)
  const req = translated?.request ?? body
  const c = validateDecision(req)
  if (!c.ok()) return yield* c.error()
  const model = req["model"] as string // validated
  const spec = h.opts.catalog.byId(model)
  if (spec === undefined) {
    const t = yield* importedTask(h, model)
    if (t !== "" && t !== "decision") return yield* unsupported(`Model '${model}' is not a decision model.`, "model")
  }
  if (spec !== undefined && !isDecision(spec)) {
    return yield* unsupported(
      `Model '${spec.modelId}' is not a decision model. Choose a model whose architecture.output_modalities include "decisions" from GET /v1/models.`,
      "model"
    )
  }
  // A missing or blank instructions defaults to the question id.
  for (const [id, q] of Object.entries(req["questions"] as Obj)) {
    const qm = q as Obj // validated: objects
    const ins = get(qm, "instructions")
    if (!has(qm, "instructions") || (typeof ins === "string" && ins.trim() === "")) qm["instructions"] = id
  }
  return yield* inferLLM(h, model, req, { path: "/v1/systemone", kind: "decision", project: translated?.project })
})
