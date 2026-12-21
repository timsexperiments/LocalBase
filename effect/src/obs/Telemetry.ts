// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Logs, traces and metrics.
 *
 * - File: `<root>/logs/events.jsonl`, the schema-2 events Go writes, line for line ({@link Handler}),
 *   rotated at 10 MiB with five archives, `audit.*` events kept in `audit.jsonl` too ({@link Sink}).
 *   Each Effect log becomes one event: its annotations are the attributes Go's slog call carries
 *   (`event`, `category`, `component`, `runtime`, `request_id`, `error`, `http`, …).
 * - Console: a foreground serve (not a service, not --json) also prints each event line on stderr, as
 *   Go does.
 * - OTLP/HTTP protobuf, configured as Go configures it (saved endpoint, headers and sample
 *   percentage, overridden by OTEL_*; per-signal endpoints and headers): traces of the spans Go
 *   starts (server spans and `otlp/trace.withSpan`; other Effect spans are not exported), and the
 *   event lines themselves as log records, both sent as Go sends them (src/otlp). An event then names its span (`trace`), when that span
 *   is recorded. Effect metrics go to `<base>/v1/metrics` through Effect's own OtlpMetrics,
 *   with no proxy and no redirect.
 */
import { Cause, Context, Effect, Layer, Logger, Option, References, Tracer } from "effect"
import type { LogLevel } from "effect"
import { OtlpMetrics, OtlpSerialization } from "effect/observability"
import type { GatewaySettings } from "../conf/GatewayConfig.ts"
import * as localhttp from "../localhttp/localhttp.ts"
import { EXPORT_TIMEOUT_MS } from "../otlp/export.ts"
import { startWith } from "../otlp/runtime.ts"
import { correlation } from "../otlp/trace.ts"
import { Version as VERSION } from "../version/version.ts"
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

/** An event name given as the message, as the older parts of this build log ("runtime.ready"). */
const EVENT_NAME_MESSAGE = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*[._-][a-z0-9]+$/

const HTTP_FIELDS = ["method", "path", "status", "durationMs"]

/** The message text, and the first Error given as a part of it (Go logs that as `error`). */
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
 * The record an Effect log makes. Annotations are its attributes in order; `http.method`,
 * `http.path`, `http.status` and `http.durationMs` form the `http` group, as Go's
 * `slog.Group("http", ...)`. With no `event` annotation, a message that is an event name is the
 * event's name too. An Error among the message parts, or else a failure in the cause, is its
 * `error`, unless one is annotated.
 */
export const toRecord = (options: Logger.Options<unknown>, correlate: boolean): LogRecord => {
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

/** An Effect logger writing schema-2 events through a handler. */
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

const otlpEnabled = (settings: GatewaySettings) => settings.otel.enabled

/** How a gateway logs (gatewayrun.Options' LogLevel and EventsToStderr). */
export interface LogOptions {
  /** The least severe event logged, as an slog level (serve's `--log-level`); default Info. */
  readonly level?: number | undefined
  /** Whether a foreground run prints the events on stderr too; serve passes `!--json`. Default true. */
  readonly eventsToStderr?: boolean | undefined
}

/** The least severe Effect log level that reaches an slog level, so Effect doesn't drop it first. */
export const effectLevel = (level: number): LogLevel.LogLevel => {
  for (const l of ["Trace", "Debug", "Info", "Warn", "Error", "Fatal"] as const) if (LEVELS[l] >= level) return l
  return "None"
}

/**
 * The event log for a gateway. A foreground run (not a service) prints the events on stderr too,
 * unless `eventsToStderr` is false (`serve --json`). Events below `level` are dropped, as Go's
 * handler drops them; Effect's minimum log level is set to match, so a debug level gets Debug logs.
 */
export const gatewayLogLayer = (logsDir: string, options: LogOptions & { readonly correlate: boolean }) => {
  const level = options.level ?? LevelInfo
  const mirror = (options.eventsToStderr ?? true) && !process.env["LOCALBASE_SERVICE_TOKEN"]
  return eventLoggerLayer({ correlate: options.correlate }).pipe(
    Layer.provideMerge(EventLog.layer(logsDir, { level, mirror: mirror ? process.stderr : undefined })),
    Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, effectLevel(level)))
  )
}

/** {@link gatewayLogLayer} for a gateway's settings. */
export const loggerLayer = (settings: GatewaySettings, options: LogOptions = {}) =>
  gatewayLogLayer(settings.paths.logs, { ...options, correlate: otlpEnabled(settings) })

/**
 * OTLP export for a gateway: the otlp runtime (traces and the event lines as logs, Go's Start) and
 * Effect's metrics exporter. Needs the event log open (EventLog), whose lines it exports and
 * where its diagnostics go.
 */
export const otlpLayer = (settings: GatewaySettings) => {
  const otel = settings.otel
  const runtime = Layer.unwrap(
    Effect.gen(function* () {
      const { handler } = yield* EventLog
      const rt = yield* startWith(otel, handler)
      return rt === undefined ? Layer.empty : Layer.succeed(Tracer.Tracer, rt.tracer)
    })
  )
  const metrics =
    otel.metricsEndpoint === ""
      ? Layer.empty
      : OtlpMetrics.layer({
          url: otel.metricsEndpoint,
          headers: otel.headers,
          resource: {
            serviceName: "local-base",
            serviceVersion: VERSION,
            attributes: { "service.namespace": "localbase" }
          },
          exportInterval: "10 seconds",
          shutdownTimeout: "5 seconds"
        }).pipe(
          Layer.provide(OtlpSerialization.layerProtobuf),
          // As traces and logs: no proxy and no redirect, so the OTLP headers reach only the collector.
          Layer.provide(localhttp.layer(EXPORT_TIMEOUT_MS))
        )
  return Layer.mergeAll(runtime, metrics)
}

/** OTLP is built after the event log, so its logger joins it instead of replacing it. */
export const layer = (settings: GatewaySettings, options: LogOptions = {}) =>
  otlpLayer(settings).pipe(Layer.provideMerge(loggerLayer(settings, options)))
