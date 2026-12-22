// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `GET /metrics`: Prometheus text of the metrics in obs/Metrics.ts, behind system:read. */
import { Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { PrometheusMetrics } from "effect/observability"

export const METRICS_PATTERN = "/metrics"

export const metrics: Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest> =
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const text = yield* PrometheusMetrics.format()
    const contentType = "text/plain; version=0.0.4"
    if (req.method === "HEAD")
      return HttpServerResponse.empty({ status: 200, headers: { "content-type": contentType } })
    return HttpServerResponse.text(text, { contentType })
  })
