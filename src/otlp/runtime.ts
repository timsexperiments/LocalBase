// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * OTLP/HTTP protobuf export of traces, event log lines and metrics through Effect's exporters. The
 * OTLP headers reach only the collector: no proxy, no redirect.
 */
import { Cause, Duration, Effect, Layer, Logger, References, Scope, Tracer } from "effect"
import { HttpClientError } from "effect/http"
import { OtlpExporter, OtlpMetrics, OtlpResource, OtlpSerialization, OtlpTracer } from "effect/observability"
import * as localhttp from "../localhttp/localhttp.ts"
import { type Handler, LevelWarn, LOCAL_ONLY } from "../obs/handler.ts"
import { withoutPaths } from "../obs/event.ts"
import type { OtelConfig } from "../obs/otelresolve.ts"
import { isObject } from "../shared/guards.ts"
import { Version } from "../version/version.ts"
import { makeTracer } from "./trace.ts"

const EXPORT_TIMEOUT_MS = 5000
const SHUTDOWN_TIMEOUT = "5 seconds"
const BATCH = { exportInterval: "1 second", maxBatchSize: 256, shutdownTimeout: SHUTDOWN_TIMEOUT } as const

const resource = {
  serviceName: "local-base",
  serviceVersion: Version,
  attributes: { "service.namespace": "localbase" }
}

export interface Runtime {
  readonly tracer: Tracer.Tracer
  /** Sends everything queued so far and waits for it. */
  readonly flush: Effect.Effect<void>
}

const failureDetail = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.squash(cause)
  if (!HttpClientError.isHttpClientError(error)) return "export failed"
  return error.reason._tag === "StatusCodeError"
    ? `collector responded with HTTP ${error.reason.response.status}`
    : "collector unreachable"
}

/**
 * The exporters' own logger. It writes to the local log only, so a failing collector can't feed
 * itself, and never writes the request, which holds the OTLP headers.
 */
const failureLogger = (handler: Handler) =>
  Logger.make<unknown, void>(({ cause, fiber }) => {
    handler.log(
      LevelWarn,
      "OTLP export failed.",
      ["event", "observability.export-failed"],
      ["category", "logging"],
      ["component", "otel"],
      [LOCAL_ONLY, true],
      ["exporter", fiber.getRef(References.CurrentLogAnnotations)["module"]],
      ["detail", failureDetail(cause)]
    )
  })

const SEVERITY_NUMBERS: Record<string, number> = { debug: 5, info: 9, warn: 13, error: 17 }

const exportedValue = (v: unknown): unknown => (typeof v === "string" ? withoutPaths(v) : v)

/** What the local log says about a person, a sign-in or a file here. */
const KEPT_LOCAL = new Set(["session_id", "link_id", "auth_principal_name", "root", "path", "file"])

const exportedAttributes = (event: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(isObject(event["attributes"]) ? event["attributes"] : {}).filter(([key]) => !KEPT_LOCAL.has(key))
  )

/** The OTLP log record for a written event, which already holds no credential or content. */
const logRecord = (event: Readonly<Record<string, unknown>>) => {
  const http = isObject(event["http"]) ? event["http"] : {}
  const error = isObject(event["error"]) ? event["error"] : {}
  const attributes = {
    "localbase.event_id": event["id"],
    "localbase.schema_version": event["schemaVersion"],
    "event.name": event["eventName"],
    "event.category": event["category"],
    "localbase.component": event["component"],
    "localbase.runtime": event["runtime"],
    "localbase.request_id": event["requestId"],
    "http.request.method": http["method"],
    "http.route": http["path"],
    "http.response.status_code": http["status"],
    "localbase.http.duration_ms": http["durationMs"],
    "error.type": error["type"],
    "error.message": error["message"],
    "error.code": error["code"],
    ...exportedAttributes(event)
  }
  const severity = String(event["severity"])
  const trace = isObject(event["trace"]) ? event["trace"] : undefined
  const time = String(BigInt(Date.parse(String(event["timestamp"]))) * 1_000_000n)
  return {
    timeUnixNano: time,
    observedTimeUnixNano: time,
    severityNumber: SEVERITY_NUMBERS[severity],
    severityText: severity.toUpperCase(),
    body: { stringValue: withoutPaths(String(event["message"])) },
    attributes: OtlpResource.entriesToAttributes(
      Object.entries(attributes).flatMap(([k, v]) => (v === undefined ? [] : [[k, exportedValue(v)]]))
    ),
    droppedAttributesCount: 0,
    ...(trace === undefined ? {} : { traceId: String(trace["traceId"]), spanId: String(trace["spanId"]), flags: 1 })
  }
}

const logExporter = Effect.fnUntraced(function* (url: string, headers: Record<string, string>) {
  const serialization = yield* OtlpSerialization.OtlpSerialization
  const otelResource = yield* OtlpResource.fromConfig(resource)
  return yield* OtlpExporter.make({
    ...BATCH,
    label: "OtlpLogger",
    url,
    headers,
    body: (logRecords) => [
      serialization.logs({
        resourceLogs: [{ resource: otelResource, scopeLogs: [{ scope: { name: "local-base" }, logRecords }] }]
      }),
      Effect.void
    ]
  })
})

/**
 * Starts exporting what the configuration enables, until the scope closes: the returned tracer's
 * spans, the handler's events and Effect's metrics. Undefined when nothing is enabled.
 */
export const startWith = Effect.fnUntraced(function* (
  cfg: OtelConfig & { readonly metricsEndpoint?: string },
  handler: Handler
) {
  if (!cfg.enabled) return undefined
  const services = yield* Layer.build(
    Layer.mergeAll(
      OtlpExporter.layerFlusher,
      OtlpSerialization.layerProtobuf,
      localhttp.layer(EXPORT_TIMEOUT_MS),
      Logger.layer([failureLogger(handler)])
    )
  )
  // The exporters drain side by side, so a hung collector costs one shutdown timeout, not three.
  const exporters = yield* Scope.fork(yield* Scope.Scope, "parallel")
  const provide = <A, E, R>(self: Effect.Effect<A, E, R>) =>
    self.pipe(Effect.provide(services), Effect.provideService(Scope.Scope, exporters))

  const otlpTracer =
    cfg.tracesEndpoint === ""
      ? undefined
      : yield* provide(
          OtlpTracer.make({
            ...BATCH,
            url: cfg.tracesEndpoint,
            headers: { ...cfg.headers, ...cfg.tracesHeaders },
            resource
          })
        )
  if (cfg.logsEndpoint !== "") {
    const logs = yield* provide(logExporter(cfg.logsEndpoint, { ...cfg.headers, ...cfg.logsHeaders }))
    handler.hooks.export = (event) => logs.push(logRecord(event))
    yield* Effect.addFinalizer(() => Effect.sync(() => void (handler.hooks.export = undefined)))
  }
  if (cfg.metricsEndpoint !== undefined && cfg.metricsEndpoint !== "") {
    yield* provide(
      OtlpMetrics.make({
        url: cfg.metricsEndpoint,
        headers: cfg.headers,
        resource,
        exportInterval: Duration.seconds(10),
        shutdownTimeout: SHUTDOWN_TIMEOUT
      })
    )
  }
  const flusher = yield* OtlpExporter.Flusher.pipe(Effect.provide(services))
  const runtime: Runtime = { tracer: makeTracer(cfg, undefined, otlpTracer), flush: flusher.flush }
  return runtime
})
