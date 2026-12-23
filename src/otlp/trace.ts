// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Every Effect span, redacted and sampled before an exporter sees it, and W3C trace context in and
 * out of the gateway. Nothing reaches the exporter's span except through {@link RunSpan}.
 */
import { Cause, Context, Effect, Exit, Option, Tracer } from "effect"
import { boundedText, MAX_EVENT_NAME, MAX_MESSAGE, REDACTED, sensitiveKey, withoutPaths } from "../obs/event.ts"
import { isObject } from "../shared/guards.ts"

/** OTLP status codes. */
export const StatusUnset = 0
export const StatusError = 2

const MAX_STACK = 4096

/** Addresses name files and carry signed-URL tokens, and headers carry custom credentials. */
const DROPPED_KEY = /^(?:url\.(?:full|path|query)$|http\.(?:request|response)\.header\.)/
const CONTENT_KEY = /(?:^|\.)(?:prompt|messages?|content|input|output|completion|body)$/i

const exportedText = (text: string, max: number): string => withoutPaths(boundedText(text, max))

const cleanValue = (key: string, value: unknown): unknown => {
  if (typeof value === "string") {
    if (sensitiveKey.test(key) || CONTENT_KEY.test(key)) return REDACTED
    return exportedText(value, MAX_MESSAGE)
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

/** What precedes a stack frame's path in the source tree: where this copy is installed. */
const INSTALL_DIR = /(?:file:\/\/)?(?:[A-Za-z]:)?[\\/][^()\n]*?[\\/](?=(?:src|test|node_modules)[\\/])/g

const redactedError = (name: string, message: string, stack?: string): Error => {
  const error = new Error(exportedText(message, MAX_MESSAGE))
  error.name = exportedText(name, MAX_EVENT_NAME)
  error.stack = exportedText(stack?.replace(INSTALL_DIR, "") ?? `${error.name}: ${error.message}`, MAX_STACK)
  return error
}

/** The code of an error written to answer a client. Its text can quote the request, so it is not exported. */
const answerCode = (reason: Cause.Reason<unknown>): string | undefined => {
  const error = reason._tag === "Fail" ? reason.error : undefined
  return isObject(error) && typeof error["status"] === "number" && typeof error["code"] === "string"
    ? error["code"]
    : undefined
}

const redactedCause = (cause: Cause.Cause<unknown>): Cause.Cause<Error> =>
  Cause.fromReasons(
    cause.reasons.flatMap((reason) => {
      const code = answerCode(reason)
      const errors =
        code !== undefined
          ? [redactedError(code, code)]
          : Cause.prettyErrors(Cause.fromReasons([reason]), { includeCauseInStack: true }).map((e) =>
              redactedError(e.name, e.message, e.stack)
            )
      return errors.map((e) => Cause.makeFailReason(e))
    })
  )

/** What kind of failure it was, as a word from the code. */
const failureType = (cause: Cause.Cause<unknown>): string => {
  const code = cause.reasons.map(answerCode).find((c) => c !== undefined)
  if (code !== undefined) return code
  const error = Cause.squash(cause)
  if (isObject(error) && typeof error["_tag"] === "string") return error["_tag"]
  return error instanceof Error ? error.name : "_OTHER"
}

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
): { readonly traceId: string; readonly spanId: string } | undefined => {
  let named = span
  while (named?._tag === "Span" && Context.get(named.annotations, Tracer.DisablePropagation)) {
    named = Option.getOrUndefined(named.parent)
  }
  return named?._tag === "Span" && named.sampled ? { traceId: named.traceId, spanId: named.spanId } : undefined
}

/** Runs work that outlives whatever starts it outside every trace. */
export const detached = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.updateContext(
    self,
    (context: Context.Context<R>) => Context.omit(Tracer.ParentSpan)(context) as typeof context
  )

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
  private failure: Error | undefined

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

  /** Marks the span failed although its Effect may succeed (a 5xx answer). type is a word from the code. */
  setError(type: string, reason = type): void {
    this.statusCode = StatusError
    this.failure = redactedError(type, reason)
    this.attribute("error.type", type)
  }

  end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
    if (this.status._tag === "Ended") return
    const failed = exit._tag === "Failure" && !Cause.hasInterruptsOnly(exit.cause)
    if (failed) {
      this.statusCode = StatusError
      if (this.failure === undefined) this.attribute("error.type", failureType(exit.cause))
    }
    this.status = { _tag: "Ended", startTime: this.status.startTime, endTime, exit }
    if (!this.sampled) return
    this.inner.end(endTime, this.exported(exit, failed))
    this.onEnd(this)
  }

  private exported(exit: Exit.Exit<unknown, unknown>, failed: boolean): Exit.Exit<unknown, unknown> {
    if (this.failure !== undefined) return Exit.fail(this.failure)
    return exit._tag === "Failure" && failed ? Exit.failCause(redactedCause(exit.cause)) : exit
  }
}

const nativeTracer = Tracer.make({ span: (options) => new Tracer.NativeSpan(options) })

/** The spans Effect's SQL client makes for every statement and transaction. They hold the SQL. */
const SQL_CLIENT_SPAN = /^(?:sqlite|sql\..+|(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b.*)$/

/** A span that is not exported, and whose children have its parent as theirs. */
const passThrough = (options: SpanOptions): Tracer.Span =>
  new Tracer.NativeSpan({
    ...options,
    annotations: Context.add(options.annotations, Tracer.DisablePropagation, true)
  })

/** `inner` with every span sampled and redacted; `onEnd` receives each exported span. */
export const makeTracer = (
  cfg: SamplerConfig,
  onEnd: (span: RunSpan) => void = () => {},
  inner: Tracer.Tracer = nativeTracer
): Tracer.Tracer =>
  Tracer.make({
    span: (options) =>
      SQL_CLIENT_SPAN.test(options.name)
        ? passThrough(options)
        : new RunSpan(
            inner.span({ ...options, name: exportedText(options.name, MAX_EVENT_NAME), sampled: true }),
            options,
            cfg,
            onEnd
          )
  })

/** Names the request's span by the route it reached, once that is known. */
export const nameRoute = (method: string, route: string): Effect.Effect<void> =>
  Effect.map(Effect.option(Effect.currentSpan), (current) => {
    const span = Option.getOrUndefined(current)
    if (!(span instanceof RunSpan)) return
    span.setName(`${method} ${route}`)
    span.attribute("http.route", route)
  })
