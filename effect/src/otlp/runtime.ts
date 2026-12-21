// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The exporter (Go's otlp.Runtime and otlp.Start): a tracer and a log sink sending OTLP/HTTP
 * protobuf to the endpoints the configuration resolves, each with its own headers.
 *
 * Queueing, batching and shutdown are Effect's own OTLP exporter (`OtlpExporter.make`): at most
 * 2048 items queued, batches of 256 at least every second, one export at a time, five seconds to
 * drain at shutdown. Each batch goes through Go's send policy ({@link send}) and its outcome through
 * the outage {@link Reporter}; the exporter itself only ever sees success, so it never backs off on
 * its own.
 */
import { Deferred, Effect, Exit, Result, Scope } from "effect"
import type { Tracer } from "effect"
import { HttpBody, HttpClient, HttpClientResponse } from "effect/http"
import { OtlpExporter } from "effect/observability"
import { LevelError, LevelInfo, LevelWarn, LOCAL_ONLY, type Handler } from "../obs/handler.ts"
import { OtelConfigError, resolveOtel, type OtelConfig } from "../obs/otelresolve.ts"
import { Version } from "../version/version.ts"
import { encodeLogs, encodeSpans, identity, logRecord, type LogRecordData, spanData } from "./encode.ts"
import { CLOSE_DEADLINE_MS, type Diagnostic, EXPORT_DELAY_MS, MAX_BATCH, MAX_QUEUE, Reporter, send } from "./export.ts"
import { makeTracer, type RunSpan } from "./trace.ts"

/** An active exporter. */
export interface Runtime {
  /** The tracer `Effect.withSpan` should use, when traces are exported. */
  readonly tracer: Tracer.Tracer
  /** Exports a stored log event (no-op when logs aren't exported). */
  readonly emit: (event: Record<string, unknown>) => void
  /** Exports everything queued so far and waits for it. */
  readonly flush: Effect.Effect<void>
  readonly reporter: Reporter
  readonly config: OtelConfig
}

const merge = (a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>) => ({ ...a, ...b })

const nowNanos = () => BigInt(Date.now()) * 1_000_000n

/**
 * Starts exporting under the current scope, or returns undefined when the configuration is
 * disabled. Closing the scope exports what is queued, within the close deadline, then reports
 * outages that no summary covered yet.
 */
export const make = Effect.fn("otlp.make")(function* (cfg: OtelConfig, version: string, diag: Diagnostic = () => {}) {
  if (!cfg.enabled) return undefined
  const outer = yield* Scope.Scope
  const reporter = new Reporter(diag)
  const id = identity(version)
  const counts = new WeakMap<Uint8Array, number>()
  const pending = new Set<Deferred.Deferred<void>>()
  let closing = false
  let deadlineReported = false

  /** The HTTP client the exporter sends through: Go's policy, and every outcome reported. */
  const client = (signal: string, endpoint: string, headers: Record<string, string>, unit: string) =>
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const body = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array(0)
        const count = counts.get(body) ?? 0
        const done = yield* Deferred.make<void>()
        pending.add(done)
        const report = (detail: string | undefined) => {
          if (detail === undefined) reporter.recovered(signal)
          else
            reporter.failure(signal, {
              signal,
              severity: "warn",
              message: "OTLP export failed.",
              detail,
              items: count,
              attrs: { batchSize: count }
            })
        }
        yield* send(endpoint, headers, body, unit, count).pipe(
          Effect.tap((detail) => Effect.sync(() => report(detail))),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              if (closing && !deadlineReported) {
                deadlineReported = true
                diag("warn", "OpenTelemetry shutdown deadline exceeded.", { deadlineMs: CLOSE_DEADLINE_MS })
              }
              report("exporter closed")
            })
          ),
          Effect.ensuring(
            Effect.andThen(
              Deferred.succeed(done, undefined),
              Effect.sync(() => pending.delete(done))
            )
          )
        )
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }))
      })
    )

  const flushers: Array<Effect.Effect<void>> = []
  const scopes: Array<Scope.Closeable> = []
  /** Per signal, items accepted into the queue that no batch has taken yet. */
  const queued = new Map<string, { n: number }>()
  let stopped = false

  /**
   * Go's batcher keeps taking batches after the close deadline, and each one's send fails with
   * "exporter closed". Effect's exporter drops what is left instead; report it the same way.
   */
  const reportDropped = () => {
    for (const [signal, q] of queued) {
      while (q.n > 0) {
        const n = Math.min(q.n, MAX_BATCH)
        q.n -= n
        reporter.failure(signal, {
          signal,
          severity: "warn",
          message: "OTLP export failed.",
          detail: "exporter closed",
          items: n,
          attrs: { batchSize: n }
        })
      }
    }
  }

  /** One signal's exporter, in its own scope so both drain at once at shutdown. */
  const exporter = Effect.fnUntraced(function* <T>(
    signal: string,
    endpoint: string,
    headers: Record<string, string>,
    unit: string,
    encode: (items: ReadonlyArray<T>) => Uint8Array
  ) {
    const scope = yield* Scope.make()
    scopes.push(scope)
    const q = { n: 0 }
    queued.set(signal, q)
    const flusher = yield* Effect.provide(
      Effect.gen(function* () {
        return yield* OtlpExporter.Flusher
      }),
      OtlpExporter.layerFlusher
    )
    flushers.push(flusher.flush)
    const e = yield* OtlpExporter.make({
      label: signal,
      url: endpoint,
      headers: undefined,
      exportInterval: `${EXPORT_DELAY_MS} millis`,
      maxBatchSize: MAX_BATCH,
      maxQueueSize: MAX_QUEUE,
      concurrency: 1,
      shutdownTimeout: `${CLOSE_DEADLINE_MS} millis`,
      onDrop: (n) => {
        q.n -= n
      },
      body(items: Array<T>) {
        q.n -= items.length
        const bytes = encode(items)
        counts.set(bytes, items.length)
        return [HttpBody.uint8Array(bytes, "application/x-protobuf"), Effect.void]
      }
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, client(signal, endpoint, headers, unit)),
      Effect.provideService(Scope.Scope, scope),
      Effect.provideService(OtlpExporter.Flusher, flusher)
    )
    return {
      push: (item: T) => {
        if (stopped) return // Go's batcher takes nothing once stopped
        q.n++
        e.push(item)
      }
    }
  })

  // Registered first, so it runs last: both exporters drain at once, then outages are summarized.
  yield* Scope.addFinalizer(
    outer,
    Effect.gen(function* () {
      closing = true
      yield* Effect.forEach(scopes, (s) => Scope.close(s, Exit.void), { concurrency: "unbounded", discard: true })
      stopped = true
      yield* Effect.forEach([...pending], (d) => Deferred.await(d), { discard: true })
      reportDropped()
      reporter.flush()
    })
  )

  let pushSpan: (span: RunSpan) => void = () => {}
  let pushLog: (record: LogRecordData) => void = () => {}
  if (cfg.tracesEndpoint !== "") {
    const e = yield* exporter(
      "traces",
      cfg.tracesEndpoint,
      merge(cfg.headers, cfg.tracesHeaders),
      "spans",
      (items: ReadonlyArray<RunSpan>) => encodeSpans(id, items.map(spanData))
    )
    pushSpan = e.push
  }
  if (cfg.logsEndpoint !== "") {
    const e = yield* exporter(
      "logs",
      cfg.logsEndpoint,
      merge(cfg.headers, cfg.logsHeaders),
      "log records",
      (items: ReadonlyArray<LogRecordData>) => encodeLogs(id, items)
    )
    pushLog = e.push
  }
  const runtime: Runtime = {
    tracer: makeTracer(cfg, (span) => pushSpan(span)),
    emit: (event) => pushLog(logRecord(event, nowNanos())),
    flush: Effect.forEach(flushers, (f) => f, { discard: true }),
    reporter,
    config: cfg
  }
  return runtime
})

const LEVELS: Record<string, number> = { info: LevelInfo, warn: LevelWarn, error: LevelError }

/** Exporter diagnostics as local-only events: never exported, so a failing collector can't loop. */
export const handlerDiagnostic =
  (handler: Handler): Diagnostic =>
  (severity, message, attrs) => {
    const event = severity === "info" ? "observability.export-recovered" : "observability.export-failed"
    const pairs: Array<readonly [string, unknown]> = [
      ["event", event],
      ["category", "logging"],
      ["component", "otel"],
      [LOCAL_ONLY, true]
    ]
    for (const k of Object.keys(attrs).sort()) pairs.push([k, attrs[k]])
    handler.log(LEVELS[severity] ?? LevelWarn, message, ...pairs)
  }

/**
 * Starts OTLP export when OTEL_* or the saved settings (endpoint, headers, samplePercent) enable
 * it (TS activateContextOtel): every event the handler writes is exported with its span
 * correlation, except the exporter's own diagnostics, which stay in the local log. A bad OTEL_*
 * variable fails before anything starts.
 */
export const start = Effect.fn("otlp.start")(function* (
  endpoint: string,
  headers: string,
  samplePercent: number,
  handler: Handler,
  getenv: (name: string) => string | undefined = (name) => process.env[name]
) {
  const cfg = resolveOtel(endpoint, headers, samplePercent, getenv)
  if (Result.isFailure(cfg)) return yield* cfg.failure
  return yield* startWith(cfg.success, handler)
})

/** {@link start} with a resolved configuration. */
export const startWith = Effect.fn("otlp.startWith")(function* (cfg: OtelConfig, handler: Handler) {
  const runtime = yield* make(cfg, Version, handlerDiagnostic(handler))
  if (runtime === undefined) return undefined
  handler.hooks.export = (line) => {
    let event: unknown
    try {
      event = JSON.parse(line)
    } catch {
      return
    }
    if (typeof event === "object" && event !== null && !Array.isArray(event)) {
      runtime.emit(event as Record<string, unknown>) // a parsed JSON object
    }
  }
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      handler.hooks.export = undefined
    })
  )
  return runtime
})

export { OtelConfigError }
