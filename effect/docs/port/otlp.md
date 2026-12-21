<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: otlp

`internal/otlp`: OTLP/HTTP protobuf export of traces and of the event log, without the OpenTelemetry SDK.

## Ported

| Go                      | Effect                | Shape                                                                                                                                                                                                                                                   |
| ----------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wire.go`               | `src/otlp/wire.ts`    | `Buf` (the writer: `uint`, `uintAlways`, `fixed64`, `fixed32`, `double`, `bytesField`, `str`, `message`), `fields` (`Result`, `WireError` with Go's messages)                                                                                           |
| `encode.go`             | `src/otlp/encode.ts`  | `anyValue` (Go's attribute rules), `encodeKVs`, `identity` (resource and scope), `spanFlags`, `SpanData`/`spanData`, `encodeSpans`, `logRecord` (Go's `Emit`: event → record), `encodeLogs`. Byte for byte Go's output (tested against bytes Go wrote). |
| `decode.go`             | `src/otlp/decode.ts`  | `decodeTraces`, `decodeLogs` (`Result`), `plain`, `OtlpNumber` (Go's `Number`)                                                                                                                                                                          |
| `trace.go`              | `src/otlp/trace.ts`   | `RunSpan` (an Effect `Tracer.Span`: `setName`, `setError`, `recordException`, 128 attributes, key keeps position), `withSpan` (Go's `Start`), `PassSpan`, `makeTracer`, `sample`, `ratioSample`, `extract`, `inject`, `correlation`, `Kind*`, `Status*` |
| `export.go`             | `src/otlp/export.ts`  | `send` (Effect), `retryDelay`, `parseHttpTime` (http.ParseTime), `Reporter`, `partialSuccess`, `transportFailure`, the limits                                                                                                                           |
| `export.go`, `start.go` | `src/otlp/runtime.ts` | `make(cfg, version, diag)` (scoped `Runtime`: `tracer`, `emit`, `flush`, `reporter`), `start(endpoint, headers, percent, handler, getenv)`, `startWith(cfg, handler)`, `handlerDiagnostic`                                                              |

### How the gateway uses it

- `config/GatewayConfig.ts` now resolves OTLP with obs's `resolveOtel` (as `otlp.Start` does): the saved
  `otel_endpoint`, `otel_headers`, `otel_sample_ratio` overridden by the eleven `OTEL_*` variables, per-signal
  endpoints and headers, the six samplers. A bad variable fails `serve` with Go's message (the previous code read four
  variables its own way and ignored bad ones). `settings.otel` is an `OtelConfig` plus `metricsEndpoint`.
- `obs/Telemetry.ts`'s `otlpLayer` calls `startWith` with the event log's handler and makes the otlp tracer the
  app's tracer. Only the spans Go starts with `rt.Start` are exported (Go's sampling and span encoding): server-kind
  spans (the HTTP middleware's, Go's server span), spans named as Go's (`GO_SPAN_NAMES`: `localbase.inference`,
  `localbase.backend.inference`, `localbase.run`, `localbase.backend.start`, `localbase.backend.model_load`,
  however they are started), and spans started with `otlp/trace.withSpan`. Every other Effect span (`Effect.fn`,
  plain `Effect.withSpan`: `chat.completions`, `lease.handoff`, `localbase.backend.stop`, …) is a `PassSpan`: never
  exported, never marked failed, and carrying the ids of the nearest exported span or remote parent, so children,
  propagation and log correlation see what Go's context holds (no span at all when there is none above it).
- The handler's `hooks.export` feeds every event line except
  `localbase.local_only` ones to `emit` (Go's `Emit`), and exporter diagnostics are written to the local log as Go
  writes them (`observability.export-failed`/`-recovered`, category `logging`, component `otel`, local only).
  Log correlation uses `correlation`: only a recorded span of this tracer, as Go's `Correlation`.
- Transport: each signal's batches are queued, batched and drained by Effect's own `OtlpExporter.make` (2048 queued,
  256 a batch, every second, one export at a time, five seconds to drain), through an `HttpClient` that applies Go's
  `send` and reports each outcome to the `Reporter`. The exporter only ever sees success, so its own retry and
  60-second back-off never run. Requests go through `localhttp.makeFetch` (no proxy, no redirect), as Go's transport
  has no proxy.
- Metrics (which Go does not export) stay on Effect's `OtlpMetrics.layer`, at `<base>/v1/metrics` with the general
  headers, only when a base endpoint is set (`OTEL_EXPORTER_OTLP_ENDPOINT` or the saved one). They go through
  `localhttp.layer` too (no proxy, no redirect, five seconds a call), so the headers reach only the collector.

## Go tests ported

All of them, in `test/otlp/otlp.test.ts`:

- `TestRatioSamplerGolden`, `TestRetryDelayGolden`, `TestReporterGolden` (golden `internal/otlp/testdata/golden.json`
  by path).
- `TestExportToCollector`, `TestExportFailureReporting`, `TestSamplingAndDisabled`, `TestShutdownWithHungCollector`,
  `TestPartialSuccessIsReported` (protobuf and JSON), `TestSpanSetName`, `TestStart` (off, on, a bad variable),
  `FuzzExtract`'s seeds (with the expected outcome of each). `rt.spans.flushOne()` is `runtime.flush`.

New: `test/otlp/encode.test.ts` checks `encodeSpans` and `encodeLogs` against bytes the Go build wrote for the same
span and event (attribute kinds, flags, events, status, log fields), `anyValue` edges, wire errors, partial-success
parsing (int64 clamping and exact counts), transport codes, HTTP dates, and log record times against
`time.Parse(RFC3339Nano)` values Go printed (an unparsable timestamp is Go's zero time, written as its wrapped
`UnixNano`); `otlp.test.ts` also covers trace state carried through a trace, a failed
Effect marking its span, correlation, the proxy being ignored, only explicit spans being exported (internal spans pass through), batches
still queued at the close deadline counted as "exporter closed" failures, and `send`'s Content-Type, redirect
statuses and a 2xx whose body is cut short. `test/telemetry.test.ts` gained an end-to-end run
with per-signal endpoints and headers, `parentbased_always_off` with a sampled remote parent (decoded spans and log
records), and a bad `OTEL_TRACES_SAMPLER` refusing to start.

## Deliberate differences

- **Spans are Effect spans.** Go callers hold an `*otlp.Span` and call `Start`/`End`; here `withSpan` (or a
  server-kind `Effect.withSpan`) creates a `RunSpan`. Effect's other spans are not exported (see above). `kind` comes from Effect's span kind. An Effect that ends in failure (not interruption) marks its span
  failed with the error's redacted message and records the `exception` event (type and message, no stack), as TS does
  for a thrown error; an explicit `setError`/`recordException` comes first. Effect's span `sampled` option is ignored:
  the sampler alone decides, as in Go.
- **Attribute values** follow Go's `anyValue`: strings, booleans, integral numbers up to 2^53 as ints, other numbers as
  doubles, bigints as ints; anything else is an empty AnyValue (Effect's own exporter would stringify it).
- **Batching** is Effect's exporter: a batch is sent when 256 are queued or a second after the first item, rather than
  on Go's free-running one-second ticker, and at shutdown traces and logs drain at once within five seconds. A send cut
  off by the close deadline reports "exporter closed" after the "OpenTelemetry shutdown deadline exceeded." warning,
  as Go does. Effect's exporter then drops what is still queued; the runtime counts what each signal queued and no
  batch took, and reports it as Go's batcher does after the deadline: one "exporter closed" failure per batch of up
  to 256, so the outage summary counts the lost items.
- **Transport codes**: errors come from `node:http`, so `ECONNREFUSED` is reported as `ConnectionRefused` (Bun's
  name, which TS printed); `ENETUNREACH` as `EHOSTUNREACH`.
- **`plain` of a kvlist** returns its key → value object; Go's returns nil (it reads a field the decoder never
  writes). Only tests decode.
- **Partial success as JSON**: Go's `fmt.Sprint` prints a float of 1e6 or more in e-notation, which `ParseInt` then
  refuses; `partialSuccess` reproduces that (such a count reads as 0). A count beyond int64 reads as MaxInt64 or MinInt64, as `ParseInt` returns it with its
  ignored error, and counts are printed exactly (bigint).
- The obs notes' OTLP bullet (Effect's OTLP logger exporting Effect log records) no longer holds: the event lines are
  exported, local-only ones skipped.

## Left undone

- **Inbound trace context** is still parsed by Effect's `HttpMiddleware` (`HttpTraceContext`), not `extract`: a
  `traceparent` Go refuses (version `ff`, version `00` with extra fields) may be accepted, and `tracestate` is not
  carried. Any external parent does set the span's is-remote flag. The gateway unit should build the server span's
  parent with `extract`.
- **Outbound propagation** to backends is Effect's `HttpClient` tracer propagation, which writes `b3` as well as
  `traceparent` and no `tracestate`; Go writes `traceparent` and `tracestate` only (`inject`). The gateway-infer
  unit should disable propagation (provide `HttpClient.TracerPropagationEnabled` as false) and set `inject(span)`'s headers.
- `setName` for spans renamed after an internal forward (`/app/api`) and the `localbase.run` / backend span names are
  for the gateway, runs and runtime units to use; the API is here.
