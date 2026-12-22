// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Every Effect span, redacted and sampled before an exporter sees it, and W3C trace context in and
 * out of the gateway. Nothing reaches the exporter's span except through {@link RunSpan}.
 */
import { Cause, Context, Exit, Option, Tracer } from "effect"
import { boundedText, MAX_EVENT_NAME, MAX_MESSAGE, REDACTED, sensitiveKey, withoutIdentity } from "../obs/event.ts"

/** OTLP status codes. */
export const StatusUnset = 0
export const StatusError = 2

const MAX_STACK = 4096

/** Query strings and headers carry signed-URL tokens and custom credentials. */
const DROPPED_KEY = /^(?:url\.query$|http\.(?:request|response)\.header\.)/
const CONTENT_KEY = /(?:^|\.)(?:prompt|messages?|content|input|output|completion|body)$/i

const exportedText = (text: string, max: number): string => withoutIdentity(boundedText(text, max))

const cleanValue = (key: string, value: unknown): unknown => {
  if (typeof value === "string") {
    if (sensitiveKey.test(key) || CONTENT_KEY.test(key)) return REDACTED
    return exportedText(key === "url.full" ? value.replace(/[?#].*$/s, "") : value, MAX_MESSAGE)
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return value
  return Array.isArray(value) ? value.map((v) => cleanValue(key, v)) : undefined
}

const cleanAttributes = (attributes: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(attributes)
      .filter(([key]) => !DROPPED_KEY.test(key))
      .map(([key, value]) => [key, cleanValue(key, value)])
  )

const redactedError = (name: string, message: string, stack?: string): Error => {
  const error = new Error(exportedText(message, MAX_MESSAGE))
  error.name = exportedText(name, MAX_EVENT_NAME)
  error.stack = exportedText(stack ?? `${error.name}: ${error.message}`, MAX_STACK)
  return error
}

const redactedCause = (cause: Cause.Cause<unknown>): Cause.Cause<Error> =>
  Cause.fromReasons(
    Cause.prettyErrors(cause, { includeCauseInStack: true }).map((e) =>
      Cause.makeFailReason(redactedError(e.name, e.message, e.stack))
    )
  )

export interface SamplerConfig {
  /** An OTEL_TRACES_SAMPLER name. */
  readonly sampler: string
  readonly sampleRatio: number
}

const isSampled = (cfg: SamplerConfig, parent: Option.Option<Tracer.AnySpan>, traceId: string): boolean => {
  if (cfg.sampler.startsWith("parentbased_") && Option.isSome(parent)) return parent.value.sampled
  if (cfg.sampler.endsWith("always_on")) return true
  if (cfg.sampler.endsWith("always_off")) return false
  // The last 52 bits of a trace id are random, so every span of a trace decides alike.
  return parseInt(traceId.slice(-13), 16) / 2 ** 52 >= 1 - cfg.sampleRatio
}

/** A parent read from traceparent and tracestate. */
export interface RemoteParent extends Tracer.ExternalSpan {
  readonly traceState: string
}

const TRACEPARENT = /^\s?([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?\s?$/
const ALL_ZERO = /^0+$/

const header = (headers: Readonly<Record<string, string | undefined>>, name: string): string | undefined =>
  headers[name] ?? Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1]

/** The remote parent in the request headers, or undefined when there is none or it is malformed. */
export const extract = (headers: Readonly<Record<string, string | undefined>>): RemoteParent | undefined => {
  const m = TRACEPARENT.exec(header(headers, "traceparent") ?? "")
  if (m === null) return undefined
  const [, version, traceId = "", spanId = "", flags = "00", rest] = m
  if (version === "ff" || (version === "00" && rest !== undefined)) return undefined
  if (ALL_ZERO.test(traceId) || ALL_ZERO.test(spanId)) return undefined
  return {
    _tag: "ExternalSpan",
    traceId,
    spanId,
    sampled: (parseInt(flags, 16) & 1) === 1,
    annotations: Context.empty(),
    traceState: header(headers, "tracestate") ?? ""
  }
}

const traceStateOf = (span: Tracer.AnySpan): string =>
  "traceState" in span && typeof span.traceState === "string" ? span.traceState : ""

/** The headers that carry a span's context to a downstream request. */
export const inject = (span: Tracer.AnySpan | undefined): Record<string, string> => {
  if (span === undefined) return {}
  const state = traceStateOf(span)
  return {
    traceparent: `00-${span.traceId}-${span.spanId}-${span.sampled ? "01" : "00"}`,
    ...(state === "" ? {} : { tracestate: state })
  }
}

/** The ids a log line records: only those of a span that is exported. */
export const correlation = (
  span: Tracer.AnySpan | undefined
): { readonly traceId: string; readonly spanId: string } | undefined =>
  span?._tag === "Span" && span.sampled ? { traceId: span.traceId, spanId: span.spanId } : undefined

type SpanOptions = Parameters<Tracer.Tracer["span"]>[0]

/** A span of the wrapped tracer that only ever hands it redacted text. */
export class RunSpan implements Tracer.Span {
  readonly _tag = "Span"
  name: string
  readonly sampled: boolean
  readonly traceState: string
  readonly remoteParent: boolean
  readonly attributes = new Map<string, unknown>()
  status: Tracer.SpanStatus
  statusCode = StatusUnset
  private failure: { type: string; message: string } | undefined

  constructor(
    private readonly inner: Tracer.Span,
    options: SpanOptions,
    cfg: SamplerConfig,
    private readonly onEnd: (span: RunSpan) => void
  ) {
    const parent = Option.getOrUndefined(options.parent)
    this.name = inner.name
    this.sampled = isSampled(cfg, options.parent, inner.traceId)
    this.traceState = parent === undefined ? "" : traceStateOf(parent)
    this.remoteParent = parent?._tag === "ExternalSpan"
    this.status = { _tag: "Started", startTime: options.startTime }
  }

  get traceId() {
    return this.inner.traceId
  }
  get spanId() {
    return this.inner.spanId
  }
  get parent() {
    return this.inner.parent
  }
  get annotations() {
    return this.inner.annotations
  }
  get links() {
    return this.inner.links
  }
  get kind() {
    return this.inner.kind
  }

  attribute(key: string, value: unknown): void {
    if (this.status._tag === "Ended" || DROPPED_KEY.test(key)) return
    const clean = cleanValue(key, value)
    this.attributes.set(key, clean)
    if (this.sampled) this.inner.attribute(key, clean)
  }

  event(name: string, startTime: bigint, attributes?: Record<string, unknown>): void {
    if (this.sampled)
      this.inner.event(exportedText(name, MAX_MESSAGE), startTime, attributes && cleanAttributes(attributes))
  }

  addLinks(links: ReadonlyArray<Tracer.SpanLink>): void {
    this.inner.addLinks(links.map((l) => ({ span: l.span, attributes: cleanAttributes(l.attributes) })))
  }

  /** For a span named before its route was known. */
  setName(name: string): void {
    this.name = exportedText(name, MAX_EVENT_NAME)
    Object.assign(this.inner, { name: this.name })
  }

  /** Marks the span failed although its Effect may succeed (a 5xx answer). */
  setError(message: string): void {
    this.statusCode = StatusError
    if (message !== "") this.failure ??= { type: "Error", message }
  }

  recordException(type: string, message: string): void {
    this.failure = { type, message }
  }

  end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
    if (this.status._tag === "Ended") return
    const failed = exit._tag === "Failure" && !Cause.hasInterruptsOnly(exit.cause)
    if (failed) this.statusCode = StatusError
    this.status = { _tag: "Ended", startTime: this.status.startTime, endTime, exit }
    if (!this.sampled) return
    this.inner.end(endTime, this.exported(exit, failed))
    this.onEnd(this)
  }

  private exported(exit: Exit.Exit<unknown, unknown>, failed: boolean): Exit.Exit<unknown, unknown> {
    if (this.failure !== undefined) return Exit.fail(redactedError(this.failure.type, this.failure.message))
    if (exit._tag === "Failure" && failed) return Exit.failCause(redactedCause(exit.cause))
    return this.statusCode === StatusError ? Exit.fail(redactedError("Error", "")) : exit
  }
}

const nativeTracer = Tracer.make({ span: (options) => new Tracer.NativeSpan(options) })

/** `inner` with every span sampled and redacted; `onEnd` receives each exported span. */
export const makeTracer = (
  cfg: SamplerConfig,
  onEnd: (span: RunSpan) => void = () => {},
  inner: Tracer.Tracer = nativeTracer
): Tracer.Tracer =>
  Tracer.make({
    span: (options) =>
      new RunSpan(
        inner.span({ ...options, name: exportedText(options.name, MAX_EVENT_NAME), sampled: true }),
        options,
        cfg,
        onEnd
      )
  })
