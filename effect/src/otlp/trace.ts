// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Spans (internal/otlp/trace.go) as an Effect tracer: the spans Go starts ({@link withSpan}, and
 * server spans) are {@link RunSpan}s, sampled as the JS SDK samples (OTEL_TRACES_SAMPLER and its
 * ratio), and an ended, sampled span is handed to the exporter. Every other Effect span is a
 * {@link PassSpan}, never exported. W3C trace context is read and written as Go does
 * ({@link extract}, {@link inject}).
 */
import { Cause, Context, Effect, Option, Tracer } from "effect"
import type { Exit } from "effect"
import { boundedText, MAX_MESSAGE } from "../obs/event.ts"

/** Span kinds (OTLP values). */
export const KindInternal = 1
export const KindServer = 2
export const KindClient = 3
export const KindProducer = 4
export const KindConsumer = 5

/** Status codes (OTLP values). */
export const StatusUnset = 0
export const StatusError = 2

const KINDS: Record<Tracer.SpanKind, number> = {
  internal: KindInternal,
  server: KindServer,
  client: KindClient,
  producer: KindProducer,
  consumer: KindConsumer
}

/** The most attributes a span keeps. */
export const MAX_SPAN_ATTRIBUTES = 128

const HEX_ID = /^[0-9a-f]+$/

/** An id's bytes from hex, or zeros when it isn't hex of that length (an invalid id). */
export const idBytes = (hex: string, size: number): Uint8Array => {
  const h = hex.length < size * 2 ? hex.padStart(size * 2, "0") : hex
  if (h.length !== size * 2 || !HEX_ID.test(h)) return new Uint8Array(size)
  return Uint8Array.from(Buffer.from(h, "hex"))
}

const isZero = (b: Uint8Array) => b.every((x) => x === 0)

/** Whether a span's trace and span ids are both set (SpanContext.Valid). */
export const validIds = (traceId: string, spanId: string): boolean =>
  !isZero(idBytes(traceId, 16)) && !isZero(idBytes(spanId, 8))

/** A random, non-zero id. */
export const randomId = (size: number): Uint8Array => {
  const b = new Uint8Array(size)
  do crypto.getRandomValues(b)
  while (isZero(b))
  return b
}

const toHex = (b: Uint8Array) => Buffer.from(b).toString("hex")

// --- sampling -------------------------------------------------------------------

/**
 * The JS TraceIdRatioBasedSampler: the trace id's four 32-bit words XORed, below
 * floor(ratio × 0xffffffff).
 */
export const ratioSample = (ratio: number, id: Uint8Array): boolean => {
  if (Number.isNaN(ratio) || ratio <= 0) return false
  const bound = ratio >= 1 ? 0x100000000 : Math.floor(ratio * 0xffffffff)
  let acc = 0
  for (let i = 0; i < 16; i += 4) {
    acc ^= (((id[i] ?? 0) << 24) | ((id[i + 1] ?? 0) << 16) | ((id[i + 2] ?? 0) << 8) | (id[i + 3] ?? 0)) >>> 0
  }
  return acc >>> 0 < bound
}

/** How spans are sampled: an OTEL_TRACES_SAMPLER name and its ratio. */
export interface SamplerConfig {
  readonly sampler: string
  readonly sampleRatio: number
}

/** Whether a new span is sampled, given its parent (if any) and trace id (Runtime.sample). */
export const sample = (
  cfg: SamplerConfig,
  parent: { readonly valid: boolean; readonly sampled: boolean },
  traceId: Uint8Array
): boolean => {
  const root = (): boolean => {
    switch (cfg.sampler) {
      case "always_on":
      case "parentbased_always_on":
        return true
      case "always_off":
      case "parentbased_always_off":
        return false
    }
    return ratioSample(cfg.sampleRatio, traceId)
  }
  switch (cfg.sampler) {
    case "always_on":
    case "always_off":
    case "traceidratio":
      return root()
  }
  return parent.valid ? parent.sampled : root()
}

// --- W3C trace context ----------------------------------------------------------

/** A parent read from traceparent/tracestate: an Effect external span carrying the trace state. */
export interface RemoteParent extends Tracer.ExternalSpan {
  readonly traceState: string
}

const isRemote = (s: Tracer.AnySpan): boolean => s._tag === "ExternalSpan"

// RE2's \s is [\t\n\f\r ]; `.` stops at a newline.
const traceparentRe = /^[\t\n\f\r ]?([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?[\t\n\f\r ]?$/

/** A header's value, whether the record keeps names lowercased or not. */
const header = (h: Readonly<Record<string, string | undefined>>, name: string): string | undefined => {
  const v = h[name]
  if (v !== undefined) return v
  for (const [k, x] of Object.entries(h)) if (k.toLowerCase() === name) return x
  return undefined
}

/**
 * The remote parent in traceparent/tracestate (TS W3CTraceContextPropagator), or undefined when
 * there is none or it is malformed.
 */
export const extract = (h: Readonly<Record<string, string | undefined>>): RemoteParent | undefined => {
  const m = traceparentRe.exec(header(h, "traceparent") ?? "")
  if (m === null) return undefined
  const [, version, traceId = "", spanId = "", flags = "00", rest] = m
  if (version === "ff" || (version === "00" && rest !== undefined && rest !== "")) return undefined
  if (!validIds(traceId, spanId)) return undefined
  return {
    _tag: "ExternalSpan",
    traceId,
    spanId,
    sampled: (parseInt(flags, 16) & 1) === 1,
    annotations: Context.empty(),
    traceState: header(h, "tracestate") ?? ""
  }
}

/** The span a pass-through span stands for (itself for any other span). */
const resolve = (s: Tracer.AnySpan | undefined): Tracer.AnySpan | undefined => (s instanceof PassSpan ? s.target : s)

/** The trace state a span carries: its remote parent's, inherited down the trace. */
export const traceStateOf = (span: Tracer.AnySpan): string => {
  const s = resolve(span)
  return s === undefined
    ? ""
    : s instanceof RunSpan
      ? s.traceState
      : s._tag === "ExternalSpan" && "traceState" in s && typeof s.traceState === "string"
        ? s.traceState
        : ""
}

/** The headers that carry a span's context to a downstream request (none for an invalid span). */
export const inject = (s: Tracer.AnySpan | undefined): Record<string, string> => {
  if (s === undefined || !validIds(s.traceId, s.spanId)) return {}
  const out: Record<string, string> = {
    traceparent: `00-${s.traceId}-${s.spanId}-${s.sampled ? "01" : "00"}`
  }
  const state = traceStateOf(s)
  if (state !== "") out["tracestate"] = state
  return out
}

/** The trace and span ids of a span the exporter records (TS spanCorrelation), for a log line. */
export const correlation = (
  span: Tracer.AnySpan | undefined
): { readonly traceId: string; readonly spanId: string } | undefined => {
  const s = resolve(span)
  return s !== undefined && s._tag === "Span" && s.sampled && validIds(s.traceId, s.spanId)
    ? { traceId: s.traceId, spanId: s.spanId }
    : undefined
}

// --- spans -------------------------------------------------------------------------

/** A span event: when, its name, its attributes in order. */
export interface SpanEvent {
  readonly time: bigint
  readonly name: string
  readonly attrs: ReadonlyArray<readonly [string, unknown]>
}

/**
 * One operation (Go's otlp.Span). A span that was not sampled records nothing but still carries its
 * context, so propagation keeps the trace intact.
 */
export class RunSpan implements Tracer.Span {
  readonly _tag = "Span"
  name: string
  readonly traceId: string
  readonly spanId: string
  readonly parent: Option.Option<Tracer.AnySpan>
  readonly annotations: Context.Context<never>
  readonly links: Array<Tracer.SpanLink>
  readonly kind: Tracer.SpanKind
  readonly sampled: boolean
  readonly traceState: string
  /** Whether the parent is a remote one (the span flags' is-remote bit). */
  readonly remoteParent: boolean
  status: Tracer.SpanStatus
  readonly attributes = new Map<string, unknown>()
  readonly events: Array<SpanEvent> = []
  statusCode = StatusUnset
  statusMessage = ""

  constructor(
    options: {
      readonly name: string
      readonly parent: Option.Option<Tracer.AnySpan>
      readonly annotations: Context.Context<never>
      readonly links: Array<Tracer.SpanLink>
      readonly startTime: bigint
      readonly kind: Tracer.SpanKind
    },
    cfg: SamplerConfig,
    private readonly onEnd: (span: RunSpan) => void
  ) {
    this.name = options.name
    this.parent = options.parent
    this.annotations = options.annotations
    this.links = options.links
    this.kind = options.kind
    this.status = { _tag: "Started", startTime: options.startTime }
    const p = resolve(Option.getOrUndefined(options.parent))
    const parentValid = p !== undefined && validIds(p.traceId, p.spanId)
    let traceId: Uint8Array
    if (p !== undefined && parentValid) {
      traceId = idBytes(p.traceId, 16)
      this.traceState = traceStateOf(p)
      this.remoteParent = isRemote(p)
    } else {
      traceId = randomId(16)
      this.traceState = ""
      this.remoteParent = false
    }
    this.traceId = toHex(traceId)
    this.spanId = toHex(randomId(8))
    this.sampled = sample(cfg, { valid: parentValid, sampled: p?.sampled ?? false }, traceId)
  }

  /** The OTLP kind number. */
  get kindNumber(): number {
    return KINDS[this.kind]
  }

  /** Whether the span will be exported and is still open to changes. */
  private get open(): boolean {
    return this.sampled && this.status._tag === "Started"
  }

  /** Sets an attribute; an existing key keeps its position, and at most 128 are kept. */
  attribute(key: string, value: unknown): void {
    if (!this.open) return
    if (this.attributes.has(key) || this.attributes.size < MAX_SPAN_ATTRIBUTES) this.attributes.set(key, value)
  }

  event(name: string, startTime: bigint, attributes?: Record<string, unknown>): void {
    if (!this.open) return
    this.events.push({ time: startTime, name, attrs: Object.entries(attributes ?? {}) })
  }

  addLinks(links: ReadonlyArray<Tracer.SpanLink>): void {
    if (this.status._tag === "Ended") return
    for (const l of links) this.links.push(l)
  }

  /** Renames the span before it ends (a request forwarded inside the gateway reaches its route late). */
  setName(name: string): void {
    if (this.open) this.name = name
  }

  /** Marks the span failed. */
  setError(message: string): void {
    if (!this.open) return
    this.statusCode = StatusError
    this.statusMessage = message
  }

  /** Adds the exception event TS records for a thrown error, already redacted by the caller. */
  recordException(type: string, message: string, time: bigint = nowNanos()): void {
    if (!this.open) return
    this.events.push({
      time,
      name: "exception",
      attrs: [
        ["exception.type", type],
        ["exception.message", message]
      ]
    })
  }

  /**
   * Ends the span and queues it for export. An Effect that failed (not just interrupted) marks it
   * failed, with the exception event, as a thrown error does in TS; the message is redacted.
   */
  end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
    if (this.status._tag === "Ended") return
    if (this.sampled && exit._tag === "Failure" && !Cause.hasInterruptsOnly(exit.cause)) {
      const error = Cause.prettyErrors(exit.cause)[0]
      if (error !== undefined) {
        const message = boundedText(error.message, MAX_MESSAGE)
        if (this.statusCode !== StatusError) this.setError(message)
        if (!this.events.some((e) => e.name === "exception")) this.recordException(error.name, message, endTime)
      }
    }
    this.status = { _tag: "Ended", startTime: this.status.startTime, endTime, exit }
    if (this.sampled) this.onEnd(this)
  }
}

const nowNanos = (): bigint => BigInt(Date.now()) * 1_000_000n

/**
 * Marks a span as one Go starts explicitly (`Runtime.Start`), so it is exported. Set it with
 * {@link withSpan}.
 */
export const Exported = Context.Reference<boolean>("localbase/otlp/Exported", { defaultValue: () => false })

/**
 * `Effect.withSpan` for a span the collector receives (Go's `rt.Start`): the gateway's
 * `localbase.inference`, `localbase.backend.inference`, `localbase.run` and backend lifecycle
 * spans. A server-kind span (the HTTP middleware's, Go's server span) and a span named in
 * {@link GO_SPAN_NAMES} are exported without it.
 */
export const withSpan =
  (name: string, options: Tracer.SpanOptions = {}) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.withSpan(self, name, {
      ...options,
      annotations: Context.add(options.annotations ?? Context.empty(), Exported, true)
    })

/**
 * Any other Effect span (`Effect.fn`, a plain `Effect.withSpan`): Go has no span there, so it is
 * never exported and stands for the nearest exported span or remote parent above it. It carries
 * that span's ids, so children, propagation and log correlation see what Go's context holds.
 */
export class PassSpan implements Tracer.Span {
  readonly _tag = "Span"
  readonly traceId: string
  readonly spanId: string
  readonly sampled: boolean
  readonly attributes = new Map<string, unknown>()
  status: Tracer.SpanStatus
  /** The span this one stands for, if any. */
  readonly target: Tracer.AnySpan | undefined

  constructor(
    readonly name: string,
    readonly parent: Option.Option<Tracer.AnySpan>,
    readonly annotations: Context.Context<never>,
    readonly links: Array<Tracer.SpanLink>,
    startTime: bigint,
    readonly kind: Tracer.SpanKind
  ) {
    this.target = resolve(Option.getOrUndefined(parent))
    this.traceId = this.target?.traceId ?? "0".repeat(32)
    this.spanId = this.target?.spanId ?? "0".repeat(16)
    this.sampled = this.target?.sampled ?? false
    this.status = { _tag: "Started", startTime }
  }

  attribute(): void {}
  event(): void {}
  addLinks(): void {}
  end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
    if (this.status._tag === "Started") this.status = { _tag: "Ended", startTime: this.status.startTime, endTime, exit }
  }
}

/**
 * The names of the internal and client spans Go starts (relay.go, exec.go, process.go): a span with
 * one of them is exported however it was started (`Effect.fn`, `Effect.makeSpan`).
 */
export const GO_SPAN_NAMES: ReadonlySet<string> = new Set([
  "localbase.inference",
  "localbase.backend.inference",
  "localbase.run",
  "localbase.backend.start",
  "localbase.backend.model_load"
])

/** Whether Go starts this span itself, so it is exported. */
const isExported = (options: {
  readonly name: string
  readonly kind: Tracer.SpanKind
  readonly annotations: Context.Context<never>
}) => options.kind === "server" || GO_SPAN_NAMES.has(options.name) || Context.get(options.annotations, Exported)

/**
 * A tracer making {@link RunSpan}s for exported spans (see {@link withSpan}) and {@link PassSpan}s
 * for the rest; `onEnd` receives each sampled RunSpan as it ends.
 */
export const makeTracer = (cfg: SamplerConfig, onEnd: (span: RunSpan) => void): Tracer.Tracer =>
  Tracer.make({
    span: (options) =>
      isExported(options)
        ? new RunSpan(options, cfg, onEnd)
        : new PassSpan(
            options.name,
            options.parent,
            options.annotations,
            options.links,
            options.startTime,
            options.kind
          )
  })
