// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * One admitted request's content-free outcome (internal/gateway/infer/relay.go inference): the
 * `localbase.inference` span, the `inference.completed` event, the request's usage note and its run
 * hooks, plus the gateway's inference metrics.
 */
import { Effect, Exit, Metric, type Tracer } from "effect"
import { artifactSource, primary, type Spec } from "../../catalog/spec.ts"
import { AdmissionError } from "../../memory/admission.ts"
import * as Metrics from "../../obs/Metrics.ts"
import { Group } from "../../obs/handler.ts"
import { RunSpan } from "../../otlp/trace.ts"
import { QueueFullError, QueueTimeoutError, UnavailableError } from "../../runtime/errors.ts"
import * as hooks from "../httpx/hooks.ts"
import { CurrentRecorder } from "../httpx/recorder.ts"
import { milliseconds, round2 } from "../httpx/timing.ts"
import { isObj, type Obj } from "./validate.ts"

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

const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))

export interface InferenceInit {
  readonly modality: string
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
}

export class Inference {
  readonly modality: string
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
  /** The localbase.inference span, once begun. */
  span: Tracer.Span | undefined

  constructor(i: InferenceInit) {
    this.modality = i.modality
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
  }

  /** Reads usage, timings and finish reasons from a validated backend body or stream event. */
  observe(v: Obj): void {
    const choices = v["choices"]
    if (Array.isArray(choices)) {
      for (const c of choices) {
        const fr = isObj(c) ? c["finish_reason"] : undefined
        if (typeof fr === "string") {
          this.finishReasons ??= new Set()
          this.finishReasons.add(KNOWN_FINISH_REASONS.includes(fr) ? fr : "unknown")
        }
        if (this.streaming && this.firstTokenAt === undefined && isObj(c) && isObj(c["delta"])) {
          const d = c["delta"]
          if (d["content"] || d["reasoning_content"] || d["reasoning"]) this.firstTokenAt = Date.now()
        }
      }
    }
    const u = v["usage"]
    if (isObj(u)) {
      this.promptTokens = finiteNonNeg(u["prompt_tokens"]) ?? this.promptTokens
      this.completionTokens = finiteNonNeg(u["completion_tokens"]) ?? this.completionTokens
      this.totalTokens = finiteNonNeg(u["total_tokens"]) ?? this.totalTokens
    }
    const tm = v["timings"]
    if (isObj(tm)) {
      this.promptMs = finiteNonNeg(tm["prompt_ms"]) ?? this.promptMs
      this.predictedMs = finiteNonNeg(tm["predicted_ms"]) ?? this.predictedMs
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

  /** Starts the inference span under the request's server span, with the admission facts. */
  begin(method: string): Effect.Effect<void> {
    if (this.span !== undefined) return Effect.void
    return Effect.flatMap(
      Effect.makeSpan("localbase.inference", { kind: "internal", attributes: { "http.request.method": method } }),
      (sp) =>
        Effect.sync(() => {
          this.span = sp
          sp.attribute("localbase.inference.model_id", this.modelId)
          sp.attribute("localbase.inference.runtime.name", RUNTIME_NAMES[this.modality] ?? "")
          if (this.spec !== undefined) {
            sp.attribute("localbase.inference.artifact.revision", this.revision())
            sp.attribute("localbase.inference.model.quantization", this.spec.quant)
          }
          sp.attribute("localbase.inference.admission.active", this.active)
          sp.attribute("localbase.inference.admission.slots", this.slots)
          sp.attribute("localbase.inference.admission.waiting", this.waiting)
          sp.attribute("localbase.request_id", this.requestId)
          sp.attribute("localbase.inference.queue.duration_ms", milliseconds(this.queueWaitMs))
          if (this.prepareMs !== undefined) {
            sp.attribute("localbase.inference.json_schema.requested", true)
            sp.attribute("localbase.inference.json_schema.native_mode", "requested")
            sp.attribute("localbase.inference.json_schema.preparation.duration_ms", this.prepareMs)
          }
        })
    )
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
        yield* self.noteUsage(outcome, status)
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
        const reasons = self.finishReasons === undefined ? [] : [...self.finishReasons].sort(byBytes)
        if (reasons.length > 0) attrs.push(["finish_reasons", reasons.join(",")])
        self.finishSpan(outcome, status, source, totalMs, reasons)
        yield* self.metrics(outcome, totalMs)
        const log = outcome === "error" ? Effect.logError : outcome === "cancelled" ? Effect.logWarning : Effect.logInfo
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
        self.span?.end(BigInt(Date.now()) * 1_000_000n, Exit.void)
      })
    })
  }

  /** Tells the request's hourly totals what only the inference knows (DESIGN §32). */
  private noteUsage(outcome: string, status: number): Effect.Effect<void> {
    return Effect.map(CurrentRecorder, (rec) => {
      if (rec === undefined || this.span === undefined) return
      const n = rec.usage
      n.model = this.modelId
      n.trusted = true
      n.outcome = outcome
      n.status = status
      n.queue = this.queueWaitMs
      if (this.promptTokens !== undefined || this.completionTokens !== undefined) {
        n.hasTokens = true
        if (this.promptTokens !== undefined) n.in = Math.trunc(this.promptTokens)
        if (this.completionTokens !== undefined) n.out = Math.trunc(this.completionTokens)
      }
    })
  }

  private finishSpan(outcome: string, status: number, source: string, totalMs: number, reasons: Array<string>): void {
    const sp = this.span
    if (sp === undefined) return
    sp.attribute("localbase.inference.total.duration_ms", milliseconds(totalMs))
    sp.attribute("localbase.inference.outcome", outcome)
    sp.attribute("http.response.status_code", status)
    if (this.upstreamStatus !== 0) sp.attribute("localbase.inference.upstream.status_code", this.upstreamStatus)
    if (source !== "") sp.attribute("localbase.inference.terminal.source", source)
    if (this.prepareMs !== undefined && this.schemaValidation !== "") {
      sp.attribute("localbase.inference.json_schema.validation", this.schemaValidation)
      if (this.schemaSkipReasons !== "")
        sp.attribute("localbase.inference.json_schema.skip_reasons", this.schemaSkipReasons)
    }
    for (const [k, v] of [
      ["gen_ai.usage.input_tokens", this.promptTokens],
      ["gen_ai.usage.output_tokens", this.completionTokens],
      ["localbase.inference.usage.total_tokens", this.totalTokens],
      ["localbase.inference.backend.prompt.duration_ms", this.promptMs],
      ["localbase.inference.backend.predicted.duration_ms", this.predictedMs]
    ] as const) {
      if (v !== undefined) sp.attribute(k, v)
    }
    if (reasons.length > 0) sp.attribute("localbase.inference.finish_reasons", reasons.join(","))
    if (outcome !== "completed" && sp instanceof RunSpan) sp.setError("")
  }

  /** The gateway's own inference metrics (the Go build exports none). */
  private metrics(outcome: string, totalMs: number): Effect.Effect<void> {
    const model = this.modelId
    const labels = { model, outcome, streaming: String(this.streaming) }
    const updates: Array<Effect.Effect<void>> = [
      Metric.update(Metric.withAttributes(Metrics.inferenceRequests, labels), 1),
      Metric.update(Metric.withAttributes(Metrics.inferenceDuration, labels), totalMs / 1000)
    ]
    if (this.promptTokens !== undefined) {
      updates.push(
        Metric.update(
          Metric.withAttributes(Metrics.tokenUsage, { model, "gen_ai.token.type": "input" }),
          this.promptTokens
        )
      )
    }
    if (this.completionTokens !== undefined) {
      updates.push(
        Metric.update(
          Metric.withAttributes(Metrics.tokenUsage, { model, "gen_ai.token.type": "output" }),
          this.completionTokens
        )
      )
    }
    if (this.firstTokenAt !== undefined) {
      updates.push(
        Metric.update(
          Metric.withAttributes(Metrics.timeToFirstToken, { model }),
          (this.firstTokenAt - this.started) / 1000
        )
      )
    }
    return Effect.all(updates, { discard: true })
  }
}

/** Records why a request was not admitted (logAdmissionRejection). */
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
  const metric = Metric.update(
    Metric.withAttributes(Metrics.admissionRejected, {
      reason: source === "capacity" ? "queue_full" : source === "timeout" ? "queue_timeout" : "closed"
    }),
    1
  )
  return Effect.logWarning("Inference admission was rejected.").pipe(
    Effect.annotateLogs({
      ...base,
      attributes: new Group([
        ["modality", modality],
        ["error_code", code],
        ["source", source],
        ["http_status", status]
      ])
    }),
    Effect.andThen(metric)
  )
}
