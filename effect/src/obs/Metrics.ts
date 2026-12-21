// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Metrics. The Go gateway exports traces and logs only; these are new, and
 * reach the same OTLP endpoint (`/v1/metrics`) and `GET /metrics`
 * (Prometheus text) when enabled.
 *
 * Names follow the OpenTelemetry semantic conventions where one exists
 * (`http.server.request.duration`, `gen_ai.client.token.usage`), otherwise
 * `localbase.*`.
 */
import { Metric } from "effect"

const msBoundaries = Metric.exponentialBoundaries({
  start: 1,
  factor: 2,
  count: 18
}) // 1 ms .. ~131 s
const secondsBoundaries = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10, 30, 60, 120, 300]

export const httpServerDuration = Metric.histogram("http.server.request.duration", {
  description:
    "Time to produce the HTTP response, in seconds. A streamed body is timed by localbase.inference.duration instead.",
  boundaries: secondsBoundaries
})

export const inferenceDuration = Metric.histogram("localbase.inference.duration", {
  description: "Whole inference requests, queue to last byte, in seconds, by model, outcome and streaming.",
  boundaries: secondsBoundaries
})

export const inferenceRequests = Metric.counter("localbase.inference.requests", {
  description: "Inference requests by model and outcome.",
  incremental: true
})

export const queueWait = Metric.histogram("localbase.inference.queue.duration", {
  description: "Time a request waited for an inference slot, in milliseconds.",
  boundaries: msBoundaries
})

export const timeToFirstToken = Metric.histogram("gen_ai.server.time_to_first_token", {
  description: "Time from the upstream request to the first streamed token, in seconds.",
  boundaries: secondsBoundaries
})

export const tokenUsage = Metric.counter("gen_ai.client.token.usage", {
  description: "Tokens used, by model and gen_ai.token.type (input|output).",
  incremental: true
})

export const activeRequests = Metric.gauge("localbase.inference.active", {
  description: "Requests holding an inference slot."
})

export const waitingRequests = Metric.gauge("localbase.inference.waiting", {
  description: "Requests waiting in the inference queue."
})

export const admissionRejected = Metric.counter("localbase.inference.admission.rejected", {
  description: "Requests refused admission, by reason (queue_full|queue_timeout|closed).",
  incremental: true
})

export const backendStarts = Metric.counter("localbase.backend.starts", {
  description: "Backend process starts, by runtime and result (ready|failed).",
  incremental: true
})

export const backendStartDuration = Metric.histogram("localbase.backend.start.duration", {
  description: "Time from spawning a backend to its first healthy /health, in seconds.",
  boundaries: secondsBoundaries
})

export const backendExits = Metric.counter("localbase.backend.exits", {
  description: "Backend process exits, by runtime and reason (crash|stop|switch).",
  incremental: true
})
