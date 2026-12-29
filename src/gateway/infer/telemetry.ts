// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * One admitted request's content-free outcome: the GenAI inference span, the
 * `inference.completed` event, the usage note, the run hooks and the inference metrics.
 */
import { Clock, Effect, Exit, Metric, type Tracer } from "effect"
import { artifactSource, primary, type Spec } from "../../catalog/spec.ts"
import { AdmissionError } from "../../memory/admission.ts"
import * as Metrics from "../../obs/Metrics.ts"
import { Group } from "../../obs/handler.ts"
import { RunSpan } from "../../otlp/trace.ts"
import { QueueFullError, QueueTimeoutError, UnavailableError } from "../../runtime/errors.ts"
import { isObject } from "../../shared/guards.ts"
import { compareBytes } from "../../shared/order.ts"
import * as hooks from "../httpx/hooks.ts"
import { CurrentRecorder } from "../httpx/recorder.ts"
import { milliseconds, round2 } from "../httpx/timing.ts"
import type { ToolUse } from "../../runtime/toolUse.ts"
import type { Obj } from "./validate.ts"

/** What the request asks of the model, as `gen_ai.operation.name`. */
const OPERATIONS: Readonly<Record<string, string>> = {
  llm: "chat",
  stt: "transcription",
  tts: "speech",
  image: "image_generation",
  video: "video_generation"
}

export const RUNTIME_NAMES: Readonly<Record<string, string>> = {
  llm: "llama-server",
  stt: "whisper-server",
  tts: "tts-server",
  image: "sd-server",
  video: "sd-server"
}

const KNOWN_FINISH_REASONS = ["stop", "length", "tool_calls", "content_filter", "function_call"]

const finiteNonNeg = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined

export interface InferenceInit {
  readonly modality: string
  /** Default: the modality's own. */
  readonly operation?: string | undefined
  readonly modelId: string
  readonly spec: Spec | undefined
  readonly requestId: string
  readonly started: number
  readonly queueWaitMs: number
  readonly active: number
  readonly slots: number
  readonly waiting: number
  readonly streaming?: boolean
  readonly prepareMs?: number | undefined
  /** Watches for a call of an offered tool; onToolUse runs once a completed answer has one. */
  readonly toolUse?: ToolUse | undefined
  readonly onToolUse?: Effect.Effect<void> | undefined
}

export class Inference {
  readonly modality: string
  readonly operation: string
  readonly modelId: string
  readonly spec: Spec | undefined
  readonly requestId: string
  readonly started: number
  readonly queueWaitMs: number
  readonly active: number
  readonly slots: number
  readonly waiting: number
  readonly streaming: boolean
  readonly prepareMs: number | undefined
  private readonly toolUse: ToolUse | undefined
  private readonly onToolUse: Effect.Effect<void>
  schemaValidation = ""
  schemaSkipReasons = ""
  upstreamStatus = 0
  promptTokens: number | undefined
  completionTokens: number | undefined
  totalTokens: number | undefined
  promptMs: number | undefined
  predictedMs: number | undefined
  finishReasons: Set<string> | undefined
  finished = false
  /** When the first streamed content or reasoning arrived. */
  firstTokenAt: number | undefined
  /** When the backend was called. */
  private calledAt = 0
  /** The inference span, once begun. */
  span: Tracer.Span | undefined

  constructor(i: InferenceInit) {
    this.modality = i.modality
    this.operation = i.operation ?? OPERATIONS[i.modality] ?? i.modality
    this.modelId = i.modelId
    this.spec = i.spec
    this.requestId = i.requestId
    this.started = i.started
    this.queueWaitMs = i.queueWaitMs
    this.active = i.active
    this.slots = i.slots
    this.waiting = i.waiting
    this.streaming = i.streaming ?? false
    this.prepareMs = i.prepareMs
    this.toolUse = i.toolUse
    this.onToolUse = i.onToolUse ?? Effect.void
  }

  /** Reads usage, timings and finish reasons from a validated backend body or stream event. */
  observe(v: Obj): void {
    this.toolUse?.observe(v)
    const choices = v["choices"]
    if (Array.isArray(choices)) {
      for (const c of choices) {
        const fr = isObject(c) ? c["finish_reason"] : undefined
        if (typeof fr === "string") {
          this.finishReasons ??= new Set()
          this.finishReasons.add(KNOWN_FINISH_REASONS.includes(fr) ? fr : "unknown")
        }
        if (this.streaming && this.firstTokenAt === undefined && isObject(c) && isObject(c["delta"])) {
          const d = c["delta"]
          if (d["content"] || d["reasoning_content"] || d["reasoning"]) this.firstTokenAt = Date.now()
        }
      }
    }
    const u = v["usage"]
    if (isObject(u)) {
      this.promptTokens = finiteNonNeg(u["prompt_tokens"]) ?? this.promptTokens
      this.completionTokens = finiteNonNeg(u["completion_tokens"]) ?? this.completionTokens
      this.totalTokens = finiteNonNeg(u["total_tokens"]) ?? this.totalTokens
    }
    const tm = v["timings"]
    if (isObject(tm)) {
      this.promptMs = finiteNonNeg(tm["prompt_ms"]) ?? this.promptMs
      this.predictedMs = finiteNonNeg(tm["predicted_ms"]) ?? this.predictedMs
      // A stream has usage only when the client asks for it, but always these.
      const evaluated = finiteNonNeg(tm["prompt_n"])
      if (evaluated !== undefined) this.promptTokens ??= evaluated + (finiteNonNeg(tm["cache_n"]) ?? 0)
      this.completionTokens ??= finiteNonNeg(tm["predicted_n"])
    }
  }

  /** The artifact revision the model was installed from. */
  revision(): string {
    const spec = this.spec
    if (spec === undefined) return ""
    const p = primary(spec)
    const rev = p === undefined ? "" : artifactSource(p).revision
    return rev !== "" ? rev : spec.repositoryRevision
  }

  private genAi(): Record<string, string> {
    return {
      "gen_ai.operation.name": this.operation,
      "gen_ai.provider.name": RUNTIME_NAMES[this.modality] ?? this.modality,
      "gen_ai.request.model": this.modelId
    }
  }

  /** Starts the span of the call to the backend at url, which lasts until the answer's last byte. */
  begin(url: string): Effect.Effect<void> {
    if (this.span !== undefined) return Effect.void
    const { hostname, port } = new URL(url)
    const attributes: Record<string, unknown> = {
      ...this.genAi(),
      "gen_ai.request.stream": this.streaming,
      "server.address": hostname,
      "server.port": Number(port),
      "localbase.inference.active": this.active,
      "localbase.inference.slots": this.slots,
      "localbase.inference.waiting": this.waiting,
      "localbase.inference.queue.duration_ms": milliseconds(this.queueWaitMs)
    }
    if (this.spec !== undefined) {
      attributes["localbase.model.revision"] = this.revision()
      attributes["localbase.model.quantization"] = this.spec.quant
    }
    if (this.prepareMs !== undefined) attributes["localbase.json_schema.preparation.duration_ms"] = this.prepareMs
    return Effect.map(Effect.makeSpan(`${this.operation} ${this.modelId}`, { kind: "client", attributes }), (span) => {
      this.span = span
      this.calledAt = Date.now()
    })
  }

  /** The Server-Timing header for non-streaming responses ("" for a stream). */
  serverTiming(): string {
    if (this.streaming) return ""
    const parts = [`queue;dur=${milliseconds(this.queueWaitMs).toFixed(2)}`]
    if (this.prepareMs !== undefined) parts.push(`prepare;dur=${this.prepareMs.toFixed(2)}`)
    if (this.promptMs !== undefined) parts.push(`prompt;dur=${this.promptMs.toFixed(2)}`)
    if (this.predictedMs !== undefined) parts.push(`generation;dur=${this.predictedMs.toFixed(2)}`)
    return parts.join(", ")
  }

  /** Records the outcome once: run hooks, usage note, span, metrics and the event. */
  finish(outcome: string, status: number, source: string): Effect.Effect<void> {
    const self = this
    return Effect.suspend(() => {
      if (self.finished) return Effect.void
      self.finished = true
      return Effect.gen(function* () {
        yield* hooks.finish(source)
        if (outcome === "completed" && self.toolUse?.called() === true) yield* self.onToolUse
        yield* self.noteUsage(outcome, status, source)
        const totalMs = Date.now() - self.started
        const attrs: Array<readonly [string, unknown]> = [["model_id", self.modelId]]
        if (self.spec !== undefined)
          attrs.push(["artifact_revision", self.revision()], ["quantization", self.spec.quant])
        attrs.push(
          ["runtime_name", RUNTIME_NAMES[self.modality] ?? ""],
          ["admission_active", self.active],
          ["admission_slots", self.slots],
          ["admission_waiting", self.waiting],
          ["outcome", outcome],
          ["http_status", status]
        )
        if (self.upstreamStatus !== 0) attrs.push(["upstream_status", self.upstreamStatus])
        attrs.push(
          ["total_duration_ms", round2(milliseconds(totalMs))],
          ["queue_wait_ms", round2(milliseconds(self.queueWaitMs))]
        )
        if (source !== "") attrs.push(["terminal_source", source])
        if (self.prepareMs !== undefined && self.schemaValidation !== "") {
          attrs.push(
            ["json_schema_requested", true],
            ["json_schema_native_mode", "requested"],
            ["json_schema_preparation_ms", round2(self.prepareMs)],
            ["json_schema_validation", self.schemaValidation]
          )
          if (self.schemaSkipReasons !== "") attrs.push(["json_schema_skip_reasons", self.schemaSkipReasons])
        }
        for (const [k, v] of [
          ["prompt_tokens", self.promptTokens],
          ["completion_tokens", self.completionTokens],
          ["total_tokens", self.totalTokens],
          ["prompt_duration_ms", self.promptMs],
          ["predicted_duration_ms", self.predictedMs]
        ] as const) {
          if (v !== undefined) attrs.push([k, v])
        }
        const reasons = self.finishReasons === undefined ? [] : [...self.finishReasons].sort(compareBytes)
        if (reasons.length > 0) attrs.push(["finish_reasons", reasons.join(",")])
        self.finishSpan(outcome, status, source, reasons)
        yield* self.metrics(outcome, totalMs)
        const log = outcome === "error" ? Effect.logError : Effect.logInfo
        let event = log("Inference response settled.").pipe(
          Effect.annotateLogs({
            event: "inference.completed",
            category: "runtime",
            component: "inference",
            runtime: self.modality,
            request_id: self.requestId,
            attributes: new Group(attrs)
          })
        )
        if (self.span !== undefined) event = Effect.withParentSpan(event, self.span)
        yield* event
        self.span?.end(yield* Clock.currentTimeNanos, Exit.void)
      })
    })
  }

  /** Tells the request's hourly totals what only the inference knows. */
  private noteUsage(outcome: string, status: number, source: string): Effect.Effect<void> {
    return Effect.map(CurrentRecorder, (rec) => {
      if (rec === undefined || this.span === undefined) return
      const n = rec.usage
      n.model = this.modelId
      n.trusted = true
      n.outcome = outcome
      n.status = status
      n.source = source
      n.queue = this.queueWaitMs
      if (this.promptTokens !== undefined || this.completionTokens !== undefined) {
        n.hasTokens = true
        if (this.promptTokens !== undefined) n.in = Math.trunc(this.promptTokens)
        if (this.completionTokens !== undefined) n.out = Math.trunc(this.completionTokens)
      }
    })
  }

  private finishSpan(outcome: string, status: number, source: string, reasons: Array<string>): void {
    const sp = this.span
    if (sp === undefined) return
    const firstChunkMs = this.firstTokenAt === undefined ? undefined : this.firstTokenAt - this.calledAt
    const facts: Record<string, unknown> = {
      "localbase.outcome": outcome,
      "http.response.status_code": this.upstreamStatus === 0 ? undefined : this.upstreamStatus,
      "localbase.inference.ended_by": source === "" ? undefined : source,
      "gen_ai.response.finish_reasons": reasons.length === 0 ? undefined : reasons,
      "gen_ai.response.time_to_first_chunk": firstChunkMs === undefined ? undefined : firstChunkMs / 1000,
      "gen_ai.usage.input_tokens": this.promptTokens,
      "gen_ai.usage.output_tokens": this.completionTokens,
      "localbase.inference.prompt.duration_ms": this.promptMs,
      "localbase.inference.generation.duration_ms": this.predictedMs
    }
    if (this.prepareMs !== undefined && this.schemaValidation !== "") {
      facts["localbase.json_schema.validation"] = this.schemaValidation
      if (this.schemaSkipReasons !== "") facts["localbase.json_schema.skip_reasons"] = this.schemaSkipReasons
    }
    for (const [key, value] of Object.entries(facts)) if (value !== undefined) sp.attribute(key, value)
    if (outcome === "error" && sp instanceof RunSpan) sp.setError(source || String(status))
  }

  private metrics(outcome: string, totalMs: number): Effect.Effect<void> {
    const model = this.genAi()
    const labels = { ...model, outcome, streaming: String(this.streaming) }
    const updates: Array<Effect.Effect<void>> = [
      Metric.update(Metric.withAttributes(Metrics.inferenceRequests, labels), 1),
      Metric.update(Metric.withAttributes(Metrics.inferenceDuration, labels), totalMs / 1000)
    ]
    if (this.promptTokens !== undefined) {
      updates.push(Metric.update(Metric.withAttributes(Metrics.inputTokens, model), this.promptTokens))
    }
    if (this.completionTokens !== undefined) {
      updates.push(Metric.update(Metric.withAttributes(Metrics.outputTokens, model), this.completionTokens))
    }
    if (this.firstTokenAt !== undefined) {
      updates.push(
        Metric.update(Metric.withAttributes(Metrics.timeToFirstToken, model), (this.firstTokenAt - this.started) / 1000)
      )
    }
    return Effect.all(updates, { discard: true })
  }
}

/** Records why a request was not admitted. */
export const logAdmissionRejection = (
  requestId: string,
  modality: string,
  model: string,
  err: unknown
): Effect.Effect<void> => {
  const base = {
    event: "inference.admission-rejected",
    category: "runtime",
    component: "inference",
    runtime: modality,
    request_id: requestId
  }
  let code: string
  let source: string
  let status: number
  if (err instanceof QueueFullError) [code, source, status] = ["inference_queue_full", "capacity", 429]
  else if (err instanceof QueueTimeoutError) [code, source, status] = ["inference_queue_timeout", "timeout", 429]
  else if (err instanceof UnavailableError) [code, source, status] = ["service_unavailable", "unavailable", 503]
  else if (err instanceof AdmissionError) {
    return Effect.logWarning("Memory admission rejected the runtime.").pipe(
      Effect.annotateLogs({
        ...base,
        attributes: new Group([
          ["modality", modality],
          ["model_id", model],
          ["reason", err.reason],
          ["requested_bytes", err.requestedBytes],
          ["demand_confidence", err.confidence]
        ])
      })
    )
  } else return Effect.void
  return Effect.logWarning("Inference admission was rejected.").pipe(
    Effect.annotateLogs({
      ...base,
      attributes: new Group([
        ["modality", modality],
        ["error_code", code],
        ["source", source],
        ["http_status", status]
      ])
    })
  )
}
