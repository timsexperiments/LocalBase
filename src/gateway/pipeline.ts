// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * One request through every stage: begin (its id, its Recorder, its body guard), trace (the server
 * span), then early refusals and dispatch, and the request log, whether it was answered, failed or
 * abandoned.
 */
import { Cause, Effect, Exit, Option, Scope } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { withLookupState } from "../auth/lookup.ts"
import { extract } from "../otlp/trace.ts"
import { errorText } from "../shared/errors.ts"
import { logAt, type Route } from "./audit.ts"
import { isUIAccessPath, pathOf } from "./browser/paths.ts"
import { authRequestOf, CurrentExchange, type Exchange } from "./exchange.ts"
import * as ApiError from "./httpx/errors.ts"
import type { BodyGuard, Limits } from "./httpx/limits.ts"
import { type Conn, CurrentRecorder, Recorder } from "./httpx/recorder.ts"
import { forbiddenAnswer } from "./identity.ts"
import { CurrentRequestId } from "./infer/handler.ts"
import { isPoll, routeLabel } from "./labels.ts"
import { type Match, Mux, redirectAnswer } from "./mux.ts"
import { noAuthRefusal } from "./noauth.ts"
import type { RequestLog } from "./requestLog.ts"
import { writeResponse } from "./write.ts"

export const newRequestId = (): string => "lbreq_" + crypto.randomUUID()

export const matchRoute = (mux: Mux<Route>, req: HttpServerRequest.HttpServerRequest): Match<Route> => {
  const q = req.url.indexOf("?")
  return mux.match(q < 0 ? req.url : req.url.slice(0, q), q < 0 ? "" : req.url.slice(q + 1), req.method)
}

const patternOf = (m: Match<Route>): string => (m._tag === "none" ? "" : m.pattern)

/** What the mux does with a request; the pattern it reached is copied to the exchange. */
export const dispatch = (
  req: HttpServerRequest.HttpServerRequest,
  m: Match<Route>
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, Scope.Scope> =>
  Effect.gen(function* () {
    const ex = yield* CurrentExchange
    if (m._tag === "none") return ApiError.toResponse(ApiError.notFound())
    if (ex !== undefined) ex.pattern = m.pattern
    if (m._tag === "redirect") {
      const a = redirectAnswer(req.method, m.location)
      return HttpServerResponse.text(a.body, { status: a.status, headers: a.headers })
    }
    return yield* Effect.provideService(m.handler, HttpServerRequest.HttpServerRequest, req)
  })

export interface Pipeline {
  readonly noAuth: boolean
  readonly limits: Limits
  readonly mux: Mux<Route>
  readonly log: RequestLog
}

/** What is refused before any route runs; undefined when nothing is. */
const refuseEarly = (
  noAuth: boolean,
  req: HttpServerRequest.HttpServerRequest,
  ex: Exchange,
  pattern: string
): Effect.Effect<HttpServerResponse.HttpServerResponse | undefined> =>
  Effect.gen(function* () {
    const path = pathOf(req.url)
    if (noAuth) {
      const why = noAuthRefusal(authRequestOf(req, ex), path)
      if (why !== "") return ApiError.toResponse(ApiError.noAuthRefused(why))
    }
    // No method is exempt from authentication. This gateway sends no CORS headers, so OPTIONS has no
    // use outside the browser layer's own paths: it is refused before any handler.
    if (req.method === "OPTIONS" && !isUIAccessPath(path)) {
      ex.pattern = pattern
      return yield* forbiddenAnswer
    }
    return undefined
  })

const aborted = (signal: AbortSignal): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    if (signal.aborted) return resume(Effect.void)
    const on = () => resume(Effect.void)
    signal.addEventListener("abort", on, { once: true })
    return Effect.sync(() => signal.removeEventListener("abort", on))
  })

interface Begun {
  readonly rec: Recorder
  readonly req: HttpServerRequest.HttpServerRequest
  readonly ex: Exchange
  readonly probe: Match<Route>
  readonly start: number
  readonly id: string
  readonly name: ReturnType<typeof routeLabel>
}

const stages = (
  pipeline: Pipeline,
  { rec, req, ex, probe, start, id, name }: Begun
): Effect.Effect<{ readonly abort: boolean }, never, HttpServerRequest.HttpServerRequest | Scope.Scope> =>
  Effect.gen(function* () {
    yield* Effect.annotateCurrentSpan({ "localbase.request_id": id })
    if (name.family !== "") {
      yield* Effect.annotateCurrentSpan({
        "localbase.route.family": name.family,
        "localbase.route.segments": name.segments
      })
    }
    let answered = false
    const answer = Effect.gen(function* () {
      const early = yield* refuseEarly(pipeline.noAuth, req, ex, patternOf(probe))
      const response = early ?? (yield* dispatch(req, probe))
      yield* writeResponse(rec, req, response)
      if (rec.discarding()) {
        rec.timeoutAnswer = true
        yield* writeResponse(rec, req, ApiError.toResponse(ApiError.requestTimedOut()))
      }
      answered = true
    })
    const signal = ex.signal
    const exit = yield* Effect.exit(signal === undefined ? answer : Effect.raceFirst(answer, aborted(signal)))
    let abort = false
    let clientGone = false
    // The client went away before the answer was done (the race's other side won): a 499 unless the
    // answer had started.
    const cut = Exit.isSuccess(exit) && !answered
    if (cut || (Exit.isFailure(exit) && (Cause.hasInterruptsOnly(exit.cause) || signal?.aborted === true))) {
      clientGone = true
      // What was sent is not what it asked for.
      if (rec.status === 0) rec.status = 499
      else rec.sendFailed = true
    } else if (Exit.isFailure(exit)) {
      yield* logAt("error", "Handler panicked.", {
        event: "http.panic",
        request_id: id,
        error: errorText(Cause.squash(exit.cause))
      })
      if (rec.status === 0) {
        yield* writeResponse(rec, req, ApiError.toResponse(ApiError.serviceUnavailable("Gateway")))
      } else abort = true
    } else if (signal?.aborted === true) {
      clientGone = true
    }
    yield* pipeline.log.finish({ rec, req, ex, start, id, startLabel: name.label, clientGone })
    return { abort }
  })

/**
 * Runs a request in its span: part of the trace its client names, else of the page or run that makes
 * it inside the gateway, else a trace of its own.
 */
const inRequestSpan = <A, E, R>(
  work: Effect.Effect<A, E, R>,
  req: HttpServerRequest.HttpServerRequest,
  route: string
) =>
  Effect.flatMap(Effect.option(Effect.currentParentSpan), (caller) => {
    const parent = extract(req.headers as Readonly<Record<string, string | undefined>>)
    return Effect.withSpan(work, `${req.method} ${route}`, {
      kind: parent === undefined && Option.isSome(caller) ? "internal" : "server",
      ...(parent === undefined ? {} : { parent }),
      attributes: { "http.request.method": req.method, "http.route": route }
    })
  })

/**
 * Answers one request on conn. guard is the body's guard on a client's connection (undefined in
 * process). abort says the connection must be broken.
 */
export const handleRequest = (
  pipeline: Pipeline,
  conn: Conn,
  req: HttpServerRequest.HttpServerRequest,
  ex: Exchange,
  guard?: BodyGuard | undefined
): Effect.Effect<{ readonly abort: boolean }> =>
  Effect.suspend(() => {
    const start = Date.now()
    const id = newRequestId()
    conn.headers.set("X-Localbase-Request-Id", id)
    const rec = new Recorder(conn)
    rec.sendsWithin(pipeline.limits.writeStall)
    if (guard !== undefined) {
      rec.body = guard
      guard.onRead = (chunk) => {
        for (const t of ex.taps) t(chunk)
      }
      if (pipeline.noAuth) guard.authenticated()
    }
    // The span is named by the route the mux would choose.
    const probe = matchRoute(pipeline.mux, req)
    const path = pathOf(req.url)
    const name = routeLabel(patternOf(probe), path)
    const work = stages(pipeline, { rec, req, ex, probe, start, id, name })
    const traced = isPoll(req.method, name.label, path, req.headers["hx-request"] === "true")
      ? Effect.withTracerEnabled(work, false) // else what it does would start traces of its own
      : inRequestSpan(work, req, name.label)
    return traced.pipe(
      Effect.provideService(CurrentRecorder, rec),
      Effect.provideService(CurrentExchange, ex),
      Effect.provideService(CurrentRequestId, id),
      Effect.provideService(HttpServerRequest.HttpServerRequest, req),
      withLookupState,
      Effect.scoped
    )
  })

/**
 * Runs a browser's request on the routes as its identity: the mux only, inside the outer request,
 * whose Recorder and body guard it shares. Outside a request the answer gets a scope of its own.
 */
export const forwardRequest = (mux: Mux<Route>, req: HttpServerRequest.HttpServerRequest): Effect.Effect<Response> =>
  Effect.gen(function* () {
    const dispatched = dispatch(req, matchRoute(mux, req))
    const outer = yield* Effect.serviceOption(Scope.Scope)
    const response = yield* Option.isSome(outer)
      ? Effect.provideService(dispatched, Scope.Scope, outer.value)
      : Effect.scoped(dispatched)
    const context = yield* Effect.context<never>()
    return HttpServerResponse.toWeb(response, { context })
  })
