// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What the Effect gateway serves besides Go's route table (internal/gateway/routes.go is table.ts):
 * `GET /metrics`, Prometheus text of the metrics the Effect build keeps (obs/Metrics.ts), behind
 * system:read. The table, the mux and the request pipeline are in table.ts, mux.ts and server.ts.
 */
import { Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { PrometheusMetrics } from "effect/observability"

export { routeLabel } from "./table.ts"

/** The pattern /metrics is served at (not in Go's table, so not in the OpenAPI document either). */
export const METRICS_PATTERN = "/metrics"

/** The Prometheus text of every metric; HEAD answers its headers only. */
export const metrics: Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest> =
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const text = yield* PrometheusMetrics.format()
    const contentType = "text/plain; version=0.0.4"
    if (req.method === "HEAD")
      return HttpServerResponse.empty({ status: 200, headers: { "content-type": contentType } })
    return HttpServerResponse.text(text, { contentType })
  })
