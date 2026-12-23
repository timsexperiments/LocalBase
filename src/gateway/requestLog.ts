// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What happens once a request is done, answered or not: the duration metric, usage, the span's
 * attributes and the request log. Requests with no credential are rate limited in the log, and
 * counted.
 */
import { Effect, Metric } from "effect"
import { HttpServerRequest } from "effect/http"
import { ownerId } from "../auth/auth.ts"
import { lookupFailed } from "../auth/lookup.ts"
import { header } from "../auth/web.ts"
import * as Metrics from "../obs/Metrics.ts"
import { Sampler } from "../obs/sampler.ts"
import { nameRoute, RunSpan } from "../otlp/trace.ts"
import { logAt } from "./audit.ts"
import { pathOf } from "./browser/paths.ts"
import type { Config } from "./config.ts"
import { type Exchange, headersOf } from "./exchange.ts"
import type { Recorder } from "./httpx/recorder.ts"
import { quietRoute, routeLabel } from "./labels.ts"
import type { UsageCounter } from "./usage.ts"

/** What requests with no credential may write to the log. */
export const ANONYMOUS_LOG_EVERY_MS = 60_000
export const ANONYMOUS_LOG_BURST = 20

export interface FinishedRequest {
  readonly rec: Recorder
  readonly req: HttpServerRequest.HttpServerRequest
  readonly ex: Exchange
  readonly start: number
  readonly id: string
  /** The route label the span was named by when the request began. */
  readonly startLabel: string
  readonly clientGone: boolean
}

export class RequestLog {
  /** What requests with no credential may write to the log (replaced in tests). */
  anonLog = new Sampler(ANONYMOUS_LOG_EVERY_MS, ANONYMOUS_LOG_BURST)
  /** The same for server errors, which a flood of refusals must not hide. */
  private readonly anonErrorLog = new Sampler(ANONYMOUS_LOG_EVERY_MS, ANONYMOUS_LOG_BURST)
  anonRefused = 0
  anonAdminRefused = 0

  constructor(
    private readonly cfg: Config,
    private readonly usage: UsageCounter
  ) {}

  finish(done: FinishedRequest): Effect.Effect<void> {
    const self = this
    const { rec, req, ex, start, id, startLabel, clientGone } = done
    return Effect.gen(function* () {
      rec.armWrite()
      const path = pathOf(req.url)
      const { label, family, segments } = routeLabel(ex.pattern, path)
      const status = rec.finalStatus()
      const durationMs = Date.now() - start
      yield* Metric.update(
        Metric.withAttributes(Metrics.httpServerDuration, {
          "http.request.method": req.method,
          "http.route": label,
          "http.response.status_code": String(status)
        }),
        durationMs / 1000
      )
      yield* self.usage.request(rec, label, status, durationMs)
      const auth = yield* self.authTelemetry(req, rec)
      const kind = rec.errorKind()
      const span = yield* Effect.currentSpan.pipe(Effect.option)
      // Forwarded inside the gateway (/app/api): name the route it reached.
      if (ex.pattern !== "" && label !== startLabel) yield* nameRoute(req.method, label)
      if (span._tag === "Some") {
        const sp = span.value
        sp.attribute("http.response.status_code", status)
        const brokeOff = !clientGone && status < 400 && rec.usage.outcome === "error"
        const failed = status >= 400 || brokeOff
        sp.attribute("localbase.outcome", clientGone ? "cancelled" : failed ? "error" : "completed")
        const errorType = kind.code || kind.type || (brokeOff && rec.usage.source) || String(status)
        if ((status >= 500 || brokeOff) && sp instanceof RunSpan) sp.setError(errorType)
        else if (status >= 400 && !clientGone) sp.attribute("error.type", errorType)
        for (const [k, v] of auth) {
          if (k !== "auth_principal_name") sp.attribute("localbase.auth." + k.replace(/^auth_/, ""), v)
        }
      }
      const now = Date.now()
      const held = self.anonLog.flush(now) + self.anonErrorLog.flush(now)
      if (held > 0) yield* self.anonymousSummary(held)
      if (quietRoute(label, path) && status < 400) return // successful probes and polls are not logged
      const anonymous = !self.cfg.noAuth && (rec.auth === undefined || rec.auth.kind === "anonymous")
      if (anonymous && (status === 401 || status === 403)) self.anonRefused++
      const budget = status >= 500 ? self.anonErrorLog : self.anonLog
      if (anonymous && !budget.allow(now)) return // anyone can send these, so a flood can't fill the log
      let msg = `${req.method} ${label} -> ${status}`
      const attrs: Record<string, unknown> = {
        event: "http.request",
        category: "http",
        request_id: id,
        "http.method": req.method,
        "http.path": label,
        "http.status": status,
        "http.durationMs": Math.round(durationMs * 1000) / 1000
      }
      if (family !== "") {
        msg += ` (near ${family}, ${segments} segments)`
        attrs["route_family"] = family
        attrs["route_segments"] = segments
      }
      if (kind.type !== "") attrs["error_type"] = kind.type
      if (kind.code !== "") attrs["error_code"] = kind.code
      for (const [k, v] of auth) attrs[k] = v
      const expected = clientGone || (status === 401 && label === "/app/session")
      const level = status >= 500 ? "error" : status >= 400 && !expected ? "warn" : "info"
      yield* logAt(level, msg, attrs)
    })
  }

  /** Who a request acted as, without credentials. */
  private authTelemetry(
    req: HttpServerRequest.HttpServerRequest,
    rec: Recorder
  ): Effect.Effect<ReadonlyArray<readonly [string, unknown]>> {
    const self = this
    return Effect.gen(function* () {
      const p = rec.auth
      if (yield* lookupFailed) return [["auth_outcome", "unavailable"]]
      if (self.cfg.noAuth) return [["auth_outcome", "disabled"]]
      if (p === undefined) return []
      const authenticatedAs = (id: string, source: string) =>
        [
          ["auth_outcome", "authenticated"],
          ["auth_principal_id", id],
          ["auth_source", source]
        ] as const
      switch (p.kind) {
        case "api-key":
          return [...authenticatedAs(p.id, "stored_key"), ["auth_principal_name", p.name]]
        case "environment":
          return authenticatedAs("environment", "environment")
        case "browser-session":
          return authenticatedAs(ownerId(p), "browser_session")
      }
      const h = headersOf(req)
      const presented =
        self.cfg.resolver.token(h) !== "" || header(h, "Cookie") !== "" || header(h, "Cf-Access-Jwt-Assertion") !== ""
      return [["auth_outcome", presented ? "invalid" : "missing"]]
    })
  }

  private anonymousSummary(held: number): Effect.Effect<void> {
    return logAt(held === 0 ? "info" : "warn", "Requests with no credential were counted rather than logged.", {
      event: "http.anonymous-summary",
      category: "http",
      count: held,
      interval_seconds: Math.floor(ANONYMOUS_LOG_EVERY_MS / 1000),
      refused_total: this.anonRefused,
      admin_refused_total: this.anonAdminRefused
    })
  }

  /** Writes what has been counted and not yet said. */
  logHeldBack(): Effect.Effect<void> {
    const now = Date.now()
    const held = this.anonLog.drain(now) + this.anonErrorLog.drain(now)
    return held > 0 || this.anonRefused > 0 || this.anonAdminRefused > 0 ? this.anonymousSummary(held) : Effect.void
  }
}
