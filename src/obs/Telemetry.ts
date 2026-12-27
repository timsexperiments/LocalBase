// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Logs, traces and metrics.
 *
 * - File: `<root>/logs/events.jsonl`, one event per Effect log ({@link Handler}), rotated, with
 *   `audit.*` events kept in `audit.jsonl` too ({@link Sink}).
 * - Console: a foreground serve also prints each event line on stderr.
 * - OTLP: every span, the events and Effect's metrics, when configured (otlp/runtime.ts).
 */
import { Cause, Context, Effect, Layer, Logger, Option, References, Tracer } from "effect"
import type { LogLevel } from "effect"
import { environment, secretOf } from "../conf/environment.ts"
import type { GatewaySettings } from "../conf/GatewayConfig.ts"
import { startWith } from "../otlp/runtime.ts"
import { correlation } from "../otlp/trace.ts"
import { Group, Handler, LevelInfo, type LogRecord } from "./handler.ts"
import { openSink, type Sink, type Writer } from "./sink.ts"

const LEVELS: Record<LogLevel.LogLevel, number> = {
  All: -8,
  Trace: -8,
  Debug: -4,
  Info: 0,
  Warn: 4,
  Error: 8,
  Fatal: 12,
  None: 12
}

/** A message that is itself an event name ("runtime.ready"). */
const EVENT_NAME_MESSAGE = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*[._-][a-z0-9]+$/

const HTTP_FIELDS = ["method", "path", "status", "durationMs"]

/** The message text, and the first Error given as a part of it. */
const messageParts = (message: unknown): { readonly text: string; readonly error: Error | undefined } => {
  const parts: ReadonlyArray<unknown> = Array.isArray(message) ? message : [message]
  const error = parts.find((p): p is Error => p instanceof Error)
  const text = parts
    .filter((p) => !(p instanceof Error))
    .map((p) => (typeof p === "string" ? p : (JSON.stringify(p) ?? String(p))))
    .join(" ")
  return { text, error }
}

const causeText = (cause: Cause.Cause<unknown>): string => {
  const e = Cause.squash(cause)
  return e instanceof Error ? e.message : typeof e === "string" ? e : (JSON.stringify(e) ?? String(e))
}

/**
 * The record an Effect log makes. `http.method`, `http.path`, `http.status` and `http.durationMs`
 * form the `http` group. An Error among the message parts, or else a failure in the cause, is the
 * event's `error` unless one is annotated.
 */
const toRecord = (options: Logger.Options<unknown>, correlate: boolean): LogRecord => {
  const annotations = options.fiber.getRef(References.CurrentLogAnnotations)
  const attrs: Array<readonly [string, unknown]> = []
  const http: Array<readonly [string, unknown]> = []
  for (const [k, v] of Object.entries(annotations)) {
    if (k.startsWith("http.") && HTTP_FIELDS.includes(k.slice(5))) http.push([k.slice(5), v])
    else attrs.push([k, v])
  }
  if (http.length > 0) attrs.push(["http", new Group(http)])
  const { text: message, error } = messageParts(options.message)
  if (!Object.hasOwn(annotations, "event") && EVENT_NAME_MESSAGE.test(message)) attrs.unshift(["event", message])
  if (!Object.hasOwn(annotations, "error")) {
    if (error !== undefined) attrs.push(["error", error.message])
    else if (Cause.hasFails(options.cause)) attrs.push(["error", causeText(options.cause)])
  }
  let trace: LogRecord["trace"]
  if (correlate) {
    trace = correlation(Option.getOrUndefined(Context.getOption(options.fiber.context, Tracer.ParentSpan)))
  }
  return { time: options.date, level: LEVELS[options.logLevel], message, attrs, trace }
}

/** An Effect logger writing events through a handler. */
export const eventLogger = (handler: Handler, options: { readonly correlate: boolean }) =>
  Logger.make((o): void => {
    const record = toRecord(o, options.correlate)
    if (handler.enabled(record.level)) handler.handle(record)
  })

/** The open event log: doctor and status ask it for outages, a short-lived writer for AuditErr. */
export class EventLog extends Context.Service<EventLog, { readonly sink: Sink; readonly handler: Handler }>()(
  "localbase/obs/EventLog"
) {
  /** Opens `<logs>/events.jsonl` for the layer's lifetime. */
  static readonly layer = (
    logsDir: string,
    options: { readonly level?: number; readonly mirror?: Writer | undefined } = {}
  ) =>
    Layer.effect(
      EventLog,
      Effect.gen(function* () {
        const sink = yield* Effect.acquireRelease(openSink(logsDir), (s) => Effect.sync(() => void s.close()))
        if (options.mirror !== undefined) sink.mirror = options.mirror
        return { sink, handler: new Handler(sink, options.level ?? LevelInfo) }
      })
    )
}

/** Replaces the default logger with the event log, for as long as EventLog is open. */
export const eventLoggerLayer = (options: { readonly correlate: boolean }) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { handler } = yield* EventLog
      return Logger.layer([eventLogger(handler, options)])
    })
  )

/** How a gateway logs. */
export interface LogOptions {
  /** The least severe event logged (serve's `--log-level`); default Info. */
  readonly level?: number | undefined
  /** Whether a foreground run prints the events on stderr too; default true. */
  readonly eventsToStderr?: boolean | undefined
}

/** The least severe Effect log level that reaches a level, so Effect doesn't drop it first. */
export const effectLevel = (level: number): LogLevel.LogLevel => {
  for (const l of ["Trace", "Debug", "Info", "Warn", "Error", "Fatal"] as const) if (LEVELS[l] >= level) return l
  return "None"
}

/** The event log for a gateway. A foreground run, not a service, prints the events on stderr too. */
export const gatewayLogLayer = (logsDir: string, options: LogOptions & { readonly correlate: boolean }) => {
  const level = options.level ?? LevelInfo
  const events = Effect.map(secretOf(environment.serviceToken), (serviceToken) => {
    const mirror = (options.eventsToStderr ?? true) && serviceToken === ""
    return EventLog.layer(logsDir, { level, mirror: mirror ? process.stderr : undefined })
  })
  return eventLoggerLayer({ correlate: options.correlate }).pipe(
    Layer.provideMerge(Layer.unwrap(events)),
    Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, effectLevel(level)))
  )
}

/** The exporters for a gateway. Needs the open event log, whose events they send. */
const otlpLayer = (settings: GatewaySettings) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { handler } = yield* EventLog
      const runtime = yield* startWith(settings.otel, handler)
      return runtime === undefined ? Layer.empty : Layer.succeed(Tracer.Tracer, runtime.tracer)
    })
  )

/** OTLP is built after the event log, so its logger joins it instead of replacing it. */
export const layer = (settings: GatewaySettings, options: LogOptions = {}) =>
  otlpLayer(settings).pipe(
    Layer.provideMerge(gatewayLogLayer(settings.paths.logs, { ...options, correlate: settings.otel.enabled }))
  )
