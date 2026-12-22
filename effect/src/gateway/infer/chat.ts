// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * POST /v1/chat/completions, /v1/embeddings and /v1/systemone (internal/gateway/infer/chat.go): the
 * request checks, then admission on the LLM runtime and the relay. The lease is held until the
 * answer is relayed: for a stream, until the stream ends.
 */
import { translateDecisions, base64Embeddings } from "./decisions.ts"
import { asChat, type ToolNames } from "./responses.ts"
import { Config, Effect, Result, Scope } from "effect"
import { isDecision, isEmbedding, type Spec } from "../../catalog/spec.ts"
import { contextPerSequence } from "../../memory/estimate.ts"
import { marshalSorted } from "../../obs/json.ts"
import { prepare } from "../../structuredoutput/schema.ts"
import type { JsonObject } from "../../structuredoutput/json.ts"
import * as ApiError from "../httpx/errors.ts"
import * as hooks from "../httpx/hooks.ts"
import { readJSON } from "../httpx/json.ts"
import { CurrentRequestId, type Handler, leased } from "./handler.ts"
import { type InferKind, relay, runtimeError } from "./relay.ts"
import { Inference, logAdmissionRejection } from "./telemetry.ts"
import {
  get,
  trimWhitespace,
  has,
  isObj,
  number,
  type Obj,
  trimFloat,
  validateChat,
  validateDecision,
  validateEmbeddings
} from "./validate.ts"

/**
 * DefaultMaxTokens applies when a chat request sets neither max_tokens nor max_completion_tokens;
 * a positive LOCALBASE_DEFAULT_MAX_TOKENS overrides it.
 */
export const defaultMaxTokens: Effect.Effect<number> = Config.String("LOCALBASE_DEFAULT_MAX_TOKENS").pipe(
  Config.withDefault(""),
  Effect.map((v) => {
    const n = /^[+-]?\d+$/.test(v) ? Number(v) : NaN
    return Number.isSafeInteger(n) && n > 0 ? n : 4096
  }),
  Effect.orElseSucceed(() => 4096)
)

/** toolParam names the first field that asks for tool calling, or "". */
export const toolParam = (req: Obj): string => {
  const tools = get(req, "tools")
  if (Array.isArray(tools) && tools.length > 0) return "tools"
  if (has(req, "tool_choice") && req["tool_choice"] !== "none") return "tool_choice"
  const fns = get(req, "functions")
  if (Array.isArray(fns) && fns.length > 0) return "functions"
  if (has(req, "function_call") && req["function_call"] !== "none") return "function_call"
  const msgs = get(req, "messages")
  for (const [i, m] of (Array.isArray(msgs) ? msgs : []).entries()) {
    const msg = isObj(m) ? m : undefined
    if (get(msg, "role") === "tool") return `messages[${i}]`
    const calls = get(msg, "tool_calls")
    if (Array.isArray(calls) && calls.length > 0 && get(msg, "role") === "assistant") return `messages[${i}].tool_calls`
  }
  return ""
}

const DATA_KEYWORDS = ["enum", "const", "default", "examples"]
const SCHEMA_MAP_KEYWORDS = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]

/** anchorPattern wraps an unanchored pattern in ^...$. */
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
 * anchorPatterns wraps unanchored `pattern` strings in ^...$; llama.cpp rejects unanchored ones
 * while JSON Schema treats patterns as unanchored.
 */
export const anchorPatterns = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(anchorPatterns)
  if (!isObj(v)) return v
  const out: Obj = {}
  for (const [k, e] of Object.entries(v)) {
    let value: unknown
    if (k === "pattern") value = typeof e === "string" ? anchorPattern(e) : anchorPatterns(e)
    else if (DATA_KEYWORDS.includes(k)) value = e
    else if (SCHEMA_MAP_KEYWORDS.includes(k) && isObj(e)) {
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
 * prepareChat removes no-op tool fields, anchors tool schema patterns for llama.cpp's grammar
 * converter, and turns a named tool_choice into "required" over that one tool.
 */
export const prepareChat = (req: Obj): void => {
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
      if (isObj(m) && m["role"] === "assistant") {
        const calls = get(m, "tool_calls")
        if (Array.isArray(calls) && calls.length === 0) delete m["tool_calls"]
      }
    }
  }
  const raw = get(req, "tools")
  const tools = Array.isArray(raw) ? raw : []
  for (const t of tools) {
    const fn = isObj(t) ? t["function"] : undefined
    if (isObj(fn) && has(fn, "parameters")) fn["parameters"] = anchorPatterns(fn["parameters"])
  }
  const tc = get(req, "tool_choice")
  if (isObj(tc)) {
    const name = (tc["function"] as Obj)["name"] // validated: an object with a name
    const selected = tools.filter((t) => isObj(t) && isObj(t["function"]) && t["function"]["name"] === name)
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

/** inferLLM admits the request on the LLM runtime, finishes the body, and relays the backend response. */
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
      const body = marshalSorted(req)
      const t = new Inference({
        modality: "llm",
        modelId: lease.modelId,
        spec: lease.spec,
        requestId,
        started,
        queueWaitMs: lease.waitedMs,
        active: lease.active,
        slots: lease.slots,
        waiting: lease.waiting,
        streaming: o.streaming ?? false,
        prepareMs: o.prepareMs
      })
      if (o.schema !== undefined) t.schemaValidation = o.streaming ? "not_performed_streaming" : "not_performed"
      return yield* relay(
        h,
        scope,
        lease.baseUrl + o.path,
        body,
        lease.modelId,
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
export const chat = (h: Handler, responses = false) =>
  Effect.gen(function* () {
    const body = yield* readJSON
    const names: ToolNames | undefined = responses ? new Map() : undefined
    const req = names ? asChat(body, names) : body
    if (typeof req === "string") return yield* ApiError.badRequest(req)
    const c = validateChat(req)
    if (!c.ok()) return yield* c.error()
    const model = req["model"] as string // validated
    const spec = h.opts.catalog.byId(model)
    const p = toolParam(req)
    if (p !== "" && spec !== undefined && !(yield* h.hasCapability(spec, "tool-calling"))) {
      return yield* ApiError.toolCallingUnsupported(spec.modelId, p)
    }
    if (spec === undefined) {
      const t = yield* importedTask(h, model)
      if (t === "embeddings" || t === "decision") {
        return yield* ApiError.badRequest(`Model '${model}' is imported for ${t}, not chat.`)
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
    const prepMs = Math.trunc((performance.now() - prepStart) * 1000) / 1000
    if (Result.isFailure(prepared)) {
      const r = prepared.failure
      return yield* new ApiError.ApiError({
        status: 400,
        type: "invalid_request_error",
        code: r.code,
        message: r.message,
        param: "response_format.json_schema.schema"
      })
    }
    const schema = prepared.success
    const streaming = req["stream"] === true
    const explicit = has(req, "max_tokens") || has(req, "max_completion_tokens")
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
          req["max_tokens"] = Math.min(yield* defaultMaxTokens, limit, h.opts.runtimes.llm.config().ctxSize)
        })
    )
  })

/** POST /v1/embeddings. */
export const embeddings = (h: Handler) =>
  Effect.gen(function* () {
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
      const d = isObj(dims) ? dims : {}
      const fold = (name: string) => {
        // json.Unmarshal into struct{ Minimum, Maximum float64 }: names match case-insensitively.
        let v = 0
        for (const [k, x] of Object.entries(d)) if (k.toLowerCase() === name && typeof x === "number") v = x
        return v
      }
      const min = fold("minimum")
      const max = fold("maximum")
      const n = number(req["dimensions"]) ?? 0
      if (n < min || n > max) {
        const msg =
          min === max
            ? `Model '${model}' supports ${trimFloat(min)} dimensions.`
            : `Model '${model}' supports dimensions from ${trimFloat(min)} through ${trimFloat(max)}.`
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
export const systemone = (h: Handler, decisions = false) =>
  Effect.gen(function* () {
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
      if (!has(qm, "instructions") || (typeof ins === "string" && trimWhitespace(ins) === "")) qm["instructions"] = id
    }
    return yield* inferLLM(h, model, req, { path: "/v1/systemone", kind: "decision", project: translated?.project })
  })
