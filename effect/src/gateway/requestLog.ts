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
import { RunSpan } from "../otlp/trace.ts"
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
      if (span._tag === "Some") {
        const sp = span.value
        if (ex.pattern !== "" && label !== startLabel) {
          // Forwarded inside the gateway (/app/api): name the route it reached.
          if (sp instanceof RunSpan) sp.setName(`${req.method} ${label}`)
          sp.attribute("http.route", label)
        }
        sp.attribute("http.response.status_code", status)
        sp.attribute("localbase.http.response.duration_ms", durationMs)
        if ((status >= 500 || clientGone) && sp instanceof RunSpan) sp.setError("")
        if (kind.type !== "") sp.attribute("localbase.error.type", kind.type)
        if (kind.code !== "") {
          sp.attribute("localbase.error.code", kind.code)
          sp.attribute("error.type", kind.code)
        }
        for (const [k, v] of auth) sp.attribute("localbase.auth." + k.replace(/^auth_/, ""), v)
      }
      const now = Date.now()
      const held = self.anonLog.flush(now)
      if (held > 0) yield* self.anonymousSummary(held)
      if (quietRoute(label, path) && status < 400) return // successful probes and polls are not logged
      const anonymous = !self.cfg.noAuth && status < 500 && (rec.auth === undefined || rec.auth.kind === "anonymous")
      if (anonymous && (status === 401 || status === 403)) self.anonRefused++
      if (anonymous && !self.anonLog.allow(now)) return // anyone can send these, so a flood can't fill the log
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
      const level =
        status >= 500 ? "error" : status === 401 && label === "/app/session" ? "info" : status >= 400 ? "warn" : "info"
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
      if (self.cfg.noAuth || p === undefined) return [["auth_outcome", "disabled"]]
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
    const held = this.anonLog.drain(Date.now())
    return held > 0 || this.anonRefused > 0 || this.anonAdminRefused > 0 ? this.anonymousSummary(held) : Effect.void
  }
}
