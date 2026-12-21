// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The OpenAI-style error every gateway route answers with:
 * `{"error":{"message","type","param","code"}}` (internal/gateway/httpx/errors.go, json.go,
 * notconfigured.go, upstream.go, limits.go's RequestTimedOut).
 *
 * Messages, codes and headers match the Go gateway, and the body is written as Go's
 * `json.NewEncoder` writes it: `<`, `>` and `&` escaped, and a trailing newline.
 *
 * How a runtime failure becomes one of these (Go's `RuntimeError`) is `runtimeApiError` in
 * `runtime/events.ts`, beside the errors it maps.
 */
import { Data, Effect } from "effect"
import { HttpServerResponse } from "effect/http"
import { lookupFailed } from "../../auth/lookup.ts"
import { marshal } from "../../obs/json.ts"

export class ApiError extends Data.TaggedError("ApiError")<{
  readonly status: number
  readonly type: string
  readonly code: string
  readonly message: string
  readonly param?: string | undefined
  readonly headers?: Readonly<Record<string, string>> | undefined
}> {}

/** httpx.JSON's body: json.Encoder's text of v, with its newline. */
export const jsonText = (v: unknown): string => marshal(v) + "\n"

/** The envelope's body. */
export const envelope = (error: ApiError): string =>
  jsonText({
    error: { message: error.message, type: error.type, param: error.param ?? null, code: error.code }
  })

/** httpx.JSON: v as JSON with status. */
export const json = (
  status: number,
  v: unknown,
  headers: Readonly<Record<string, string>> = {}
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.text(jsonText(v), { status, headers, contentType: "application/json" })

/** httpx.JSON as a web Response, for the handlers that answer with one (the browser layer). */
export const jsonResponse = (status: number, v: unknown, headers: Readonly<Record<string, string>> = {}): Response =>
  new Response(jsonText(v), { status, headers: { ...headers, "Content-Type": "application/json" } })

const CLIENT_CLOSED = "client_closed_request"

/** clientClosed's answer is Go's bare w.WriteHeader(499): no body, so no envelope type or code to log. */
const bodiless = (error: ApiError): boolean => error.status === 499 && error.code === CLIENT_CLOSED

export const toResponse = (error: ApiError): HttpServerResponse.HttpServerResponse =>
  bodiless(error)
    ? HttpServerResponse.empty({ status: error.status, headers: error.headers ?? {} })
    : HttpServerResponse.text(envelope(error), {
        status: error.status,
        headers: error.headers ?? {},
        contentType: "application/json"
      })

/** toResponse as a web Response. */
export const toWebResponse = (error: ApiError): Response =>
  bodiless(error)
    ? new Response(null, { status: error.status, headers: { ...error.headers } })
    : new Response(envelope(error), {
        status: error.status,
        headers: { ...error.headers, "Content-Type": "application/json" }
      })

const invalid = (status: number, code: string, message: string, param?: string) =>
  new ApiError({ status, type: "invalid_request_error", code, message, param })

/** 404 route_disabled: a route this gateway does not expose. */
export const routeDisabled = () => invalid(404, "route_disabled", "This endpoint is not exposed by this gateway.")

/** 501 route_disabled: a feature this gateway runs without (NotConfigured). */
export const notConfigured = (feature: string) => invalid(501, "route_disabled", feature + " route is disabled.")

export const unauthorized = () =>
  new ApiError({
    status: 401,
    type: "invalid_request_error",
    code: "invalid_api_key",
    message: "Unauthorized: Invalid or missing API key.",
    headers: { "www-authenticate": "Bearer" }
  })

export const forbidden = () =>
  invalid(403, "insufficient_permissions", "Forbidden: The credential lacks the required permission.")

export const noAuthRefused = (message: string) => invalid(403, "no_auth_request_refused", message)

export const credentialLookupFailed = () =>
  new ApiError({
    status: 503,
    type: "api_error",
    code: "service_unavailable",
    message: "Authentication service is currently restarting or unavailable. Please try again shortly.",
    headers: { "retry-after": "5" }
  })

/**
 * httpx.Unauthorized: a 401, unless looking up the credential failed (lookup.go's
 * CredentialLookupFailed), which says nothing about it and is a 503.
 */
export const unauthorizedHere: Effect.Effect<ApiError> = Effect.map(lookupFailed, (failed) =>
  failed ? credentialLookupFailed() : unauthorized()
)

/** httpx.Forbidden: a 403, or the 503 of a failed credential lookup. */
export const forbiddenHere: Effect.Effect<ApiError> = Effect.map(lookupFailed, (failed) =>
  failed ? credentialLookupFailed() : forbidden()
)

/** httpx.CredentialLookupFailed: the 503 when the request's credential couldn't be looked up. */
export const lookupFailure: Effect.Effect<ApiError | undefined> = Effect.map(lookupFailed, (failed) =>
  failed ? credentialLookupFailed() : undefined
)

export const notFound = () => invalid(404, "not_found", "Not found.")

export const methodNotAllowed = (allow: string) =>
  new ApiError({
    status: 405,
    type: "invalid_request_error",
    code: "method_not_allowed",
    message: "Method not allowed.",
    headers: { allow }
  })

export const modelNotFound = (model: string) =>
  invalid(404, "model_not_found", `The model '${model}' does not exist.`, "model")

/** httpx.BadRequest: 400 validation_failed. */
export const validationFailed = (message: string, param?: string) => invalid(400, "validation_failed", message, param)

export const badRequest = validationFailed

export const invalidJson = () => validationFailed("Invalid JSON payload.")

export const payloadTooLarge = () =>
  new ApiError({
    status: 413,
    type: "invalid_request_error",
    code: "payload_too_large",
    message: "Request body exceeds the 25 MiB limit.",
    // The rest of the body may still be in flight: do not reuse the connection.
    headers: { connection: "close" }
  })

/**
 * 408 request_timeout: a request whose body stopped arriving (RequestTimedOut). It is best effort:
 * the connection may already be dead. Go writes it with JSON, not Error, so the param is null and
 * nothing is drained.
 */
export const requestTimedOut = () => invalid(408, "request_timeout", "The request body did not arrive in time.")

export const toolCallingUnsupported = (model: string, param: string) =>
  invalid(
    400,
    "unsupported_model_capability",
    `Model '${model}' does not support tool calling. Choose a tool-capable model from GET /v1/models.`,
    param
  )

export const contextLengthExceeded = (message: string, param = "messages") =>
  invalid(400, "context_length_exceeded", message, param)

export const queueFull = () =>
  new ApiError({
    status: 429,
    type: "rate_limit_error",
    code: "inference_queue_full",
    message: "The inference queue is full. Please try again shortly.",
    headers: { "retry-after": "1" }
  })

export const queueTimeout = () =>
  new ApiError({
    status: 429,
    type: "rate_limit_error",
    code: "inference_queue_timeout",
    message: "The inference request exceeded its queue wait deadline.",
    headers: { "retry-after": "1" }
  })

export const serviceUnavailable = (service: string) =>
  new ApiError({
    status: 503,
    type: "api_error",
    code: "service_unavailable",
    message: `${service} service is currently restarting or unavailable. Please try again shortly.`,
    headers: { "retry-after": "5" }
  })

export const backendStartupFailed = (message: string) =>
  new ApiError({
    status: 503,
    type: "api_error",
    code: "backend_startup_failed",
    message: message.slice(0, 1024),
    headers: { "retry-after": "5" }
  })

/** httpx.UpstreamFailure: 502 upstream_error, for a backend that failed or answered what can't be relayed. */
export const upstreamError = (message: string) =>
  new ApiError({
    status: 502,
    type: "server_error",
    code: "upstream_error",
    message
  })

export const upstreamFailure = upstreamError

/** Status 499: the client went away. It is answered with no body (toResponse), as Go's WriteHeader(499). */
export const clientClosed = () =>
  new ApiError({
    status: 499,
    type: "api_error",
    code: CLIENT_CLOSED,
    message: "Client closed request."
  })
