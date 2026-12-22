// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The /v1 request a run makes inside the gateway, acting as the run's caller. */
import { Effect, Option, Tracer } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import type { Principal } from "../../auth/auth.ts"
import { inject } from "../../otlp/trace.ts"
import { type RunHooks, withRunHooks } from "../httpx/hooks.ts"
import { BrowserPrincipal, CurrentPrincipal } from "../httpx/principal.ts"
import { CurrentRecorder } from "../httpx/recorder.ts"
import { readBody, type RunAnswer } from "./answer.ts"

/** The gateway's /v1 routes, as an Effect HTTP app: what serves a run's inner request. */
export type InnerHandler = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  unknown,
  HttpServerRequest.HttpServerRequest
>

// The inner request's URL is this and the target, whatever the caller's Host.
const INNER_ORIGIN = "http://localbase.internal"

/**
 * The request id the gateway's middleware put on the inner request's span, looked for from the
 * current span up to the run's own. "" when there is none.
 */
export const innerRequestId = (runSpan: Tracer.Span): Effect.Effect<string> =>
  Effect.map(Effect.option(Effect.currentParentSpan), (current) => {
    let span = Option.getOrUndefined(current)
    while (span !== undefined && span._tag === "Span" && span !== runSpan) {
      const id = span.attributes.get("localbase.request_id")
      if (typeof id === "string" && id !== "") return id
      span = Option.getOrUndefined(span.parent)
    }
    return ""
  })

export interface InnerRequest {
  readonly request: HttpServerRequest.HttpServerRequest
  readonly principal: Principal | undefined
}

/**
 * The /v1 request a run makes, acting as the caller so the /v1 guard checks their scope. The gateway
 * starts a new trace for a request that names no parent, so this one names the run's span.
 */
export const innerRequest = (
  req: HttpServerRequest.HttpServerRequest,
  target: string,
  body: Uint8Array,
  signal: AbortSignal,
  runSpan: Tracer.Span
): Effect.Effect<InnerRequest> =>
  Effect.map(CurrentPrincipal, (principal) => {
    // The caller's Host is only a header, never part of where the request goes.
    const headers = inject(runSpan)
    for (const name of ["host", "content-type"]) {
      const value = req.headers[name]
      if (value !== undefined) headers[name] = value
    }
    const request = HttpServerRequest.fromWeb(
      new Request(INNER_ORIGIN + target, { method: "POST", body: body.slice(), headers, signal })
    ).modify({ remoteAddress: req.remoteAddress })
    return { request, principal }
  })

/** Runs the /v1 handler on the inner request and reads its answer. */
export const serveInner = (
  handler: InnerHandler,
  inner: InnerRequest,
  answer: RunAnswer,
  hooks: RunHooks
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const response = yield* handler.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, inner.request),
      Effect.provideService(CurrentRecorder, undefined),
      Effect.provideService(BrowserPrincipal, inner.principal),
      Effect.catchCause(() => Effect.succeed(HttpServerResponse.empty({ status: 500 })))
    )
    for (const [k, v] of Object.entries(response.headers)) answer.headers.set(k, v)
    const type = "contentType" in response.body ? response.body.contentType : undefined
    if (!answer.headers.has("content-type") && type !== undefined && type !== "") {
      answer.headers.set("content-type", type)
    }
    answer.writeHeader(response.status)
    yield* readBody(response.body, answer)
  }).pipe(withRunHooks(hooks))
