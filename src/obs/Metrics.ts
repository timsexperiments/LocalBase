// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Metrics, sent to the OTLP endpoint (`/v1/metrics`) and served at `GET /metrics`
 * (Prometheus text) when enabled.
 *
 * Names follow the OpenTelemetry semantic conventions where one exists
 * (`http.server.request.duration`, `gen_ai.client.inference.usage.input_tokens`), otherwise
 * `localbase.*`.
 */
import { Metric } from "effect"

const seconds = { unit: "s" }
const tokens = { unit: "{token}" }

const secondsBoundaries = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10, 30, 60, 120, 300]

export const httpServerDuration = Metric.histogram("http.server.request.duration", {
  description:
    "Time to produce the HTTP response, in seconds. A streamed body is timed by localbase.inference.duration instead.",
  attributes: seconds,
  boundaries: secondsBoundaries
})

export const inferenceDuration = Metric.histogram("localbase.inference.duration", {
  description: "Whole inference requests, queue to last byte, in seconds, by model, outcome and streaming.",
  attributes: seconds,
  boundaries: secondsBoundaries
})

export const inferenceRequests = Metric.counter("localbase.inference.requests", {
  description: "Inference requests by model and outcome.",
  incremental: true
})

export const queueWait = Metric.histogram("localbase.inference.queue.duration", {
  description: "Time a request waited for its model and a slot, in seconds, without the start of its own model.",
  attributes: seconds,
  boundaries: secondsBoundaries
})

export const timeToFirstToken = Metric.histogram("gen_ai.server.time_to_first_token", {
  description: "Time from the request to the first streamed token, queue and model load included, in seconds.",
  attributes: seconds,
  boundaries: secondsBoundaries
})

export const inputTokens = Metric.counter("gen_ai.client.inference.usage.input_tokens", {
  description: "Prompt tokens used, cached ones included, by model.",
  attributes: tokens,
  incremental: true
})

export const outputTokens = Metric.counter("gen_ai.client.inference.usage.output_tokens", {
  description: "Tokens generated, reasoning included, by model.",
  attributes: tokens,
  incremental: true
})

export const activeRequests = Metric.gauge("localbase.inference.active", {
  description: "Requests holding an inference slot, by runtime."
})

export const waitingRequests = Metric.gauge("localbase.inference.waiting", {
  description: "Requests waiting in the inference queue, by runtime."
})

export const admissionRejected = Metric.counter("localbase.inference.admission.rejected", {
  description: "Requests refused admission, by runtime and reason (queue_full|queue_timeout|closed).",
  incremental: true
})

export const backendStarts = Metric.counter("localbase.backend.starts", {
  description: "Backend process starts, by runtime and result (ready|failed).",
  incremental: true
})

export const backendStartDuration = Metric.histogram("localbase.backend.start.duration", {
  description: "Time to start a backend and load its model until it answers /health, in seconds, by runtime and model.",
  attributes: seconds,
  boundaries: secondsBoundaries
})

export const backendExits = Metric.counter("localbase.backend.exits", {
  description: "Backend process ends, by runtime and reason (crash|switch|memory|unload|cancel|shutdown).",
  incremental: true
})
