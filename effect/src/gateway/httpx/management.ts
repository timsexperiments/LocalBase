// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The management routes' own error shape and bodies (internal/gateway/httpx/management.go):
 * `{"error":{"code","message"}}`, never stored, with a message from a fixed list.
 */
import { Data, Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { DecodeError, decodeFields, decodeFirst, type FieldKind } from "../../auth/godecode.ts"
import { jsonText } from "./errors.ts"
import { tooDeep, utf8Text } from "./gojson.ts"
import { readBounded } from "./json.ts"

export const MANAGEMENT_MESSAGES: Readonly<Record<string, string>> = {
  invalid_api_key: "Authentication is required.",
  insufficient_permissions: "This identity cannot perform that action.",
  validation_failed: "The management request is invalid.",
  payload_too_large: "The management request exceeds the size limit.",
  request_aborted: "The management request was cancelled.",
  provider_not_configured: "Configure a browser identity provider first.",
  email_delivery_not_configured: "Configure email delivery before enabling magic-link authentication.",
  email_delivery_in_use: "Remove the magic-link registration before disabling email delivery.",
  email_delivery_unreadable: "Unable to read email delivery configuration.",
  email_delivery_failed: "Email delivery failed.",
  policy_not_configured: "Configure a browser access policy first.",
  registration_not_found: "The identity provider registration was not found.",
  key_not_found: "The API key was not found.",
  managed_user_not_found: "The managed user was not found.",
  managed_user_exists: "The managed user already exists.",
  role_not_found: "One or more browser access roles were not found.",
  policy_conflict: "The browser access policy cannot be changed.",
  policy_revision_conflict: "The browser access policy changed. Refresh it and try again."
}

/**
 * NoStore: v as JSON with status, never stored. Takes any extra headers the route sets.
 */
export const noStore = (
  status: number,
  v: unknown,
  headers: Readonly<Record<string, string>> = {}
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.text(jsonText(v), {
    status,
    headers: { ...headers, "cache-control": "no-store" },
    contentType: "application/json"
  })

/**
 * ManagementErrorMessage: a management error with the caller's own message, for a code whose words
 * depend on what happened (email_delivery_unreadable carries LoadEmail's).
 */
export const managementErrorMessage = (status: number, code: string, message: string) =>
  // A map[string]string: Go writes its keys sorted, which "code", "message" already are.
  noStore(status, { error: { code, message } })

/** ManagementError: a management route's error, with the message the list gives its code. */
export const managementError = (status: number, code: string) =>
  managementErrorMessage(status, code, MANAGEMENT_MESSAGES[code] ?? "")

/** The most a management request's body may hold. */
export const MAX_MANAGEMENT_BODY = 64 * 1024

/** json.Valid: the text is exactly one JSON value, nested no deeper than Go allows. */
export const validJSON = (text: string): boolean => {
  if (tooDeep(text)) return false
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/** A management body that was refused: its status and code, answered by {@link managementFailureResponse}. */
export class ManagementBodyError extends Data.TaggedError("ManagementBodyError")<{
  readonly status: 400 | 413 | 499
  readonly code: "validation_failed" | "payload_too_large" | "request_aborted"
}> {}

/** The answer Go's ReadManagement writes for a refused body: ManagementError with its status and code. */
export const managementFailureResponse = (e: ManagementBodyError): HttpServerResponse.HttpServerResponse =>
  managementError(e.status, e.code)

const tooLarge = () => new ManagementBodyError({ status: 413, code: "payload_too_large" })
const invalid = () => new ManagementBodyError({ status: 400, code: "validation_failed" })

/**
 * ReadManagement: the request's body, which must be valid JSON within MAX_MANAGEMENT_BODY. When it
 * isn't, it fails with 413 payload_too_large, 499 request_aborted (the client went away) or 400
 * validation_failed; managementFailureResponse is the answer.
 */
export const readManagement: Effect.Effect<string, ManagementBodyError, HttpServerRequest.HttpServerRequest> =
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (Number(request.headers["content-length"] ?? "NaN") > MAX_MANAGEMENT_BODY) return yield* tooLarge()
    const body = yield* readBounded(MAX_MANAGEMENT_BODY).pipe(
      Effect.mapError((e) =>
        e.aborted ? new ManagementBodyError({ status: 499, code: "request_aborted" }) : invalid()
      )
    )
    if (body.length > MAX_MANAGEMENT_BODY) return yield* tooLarge()
    const text = utf8Text(body)
    if (!validJSON(text)) return yield* invalid()
    return text
  })

/**
 * StrictDecode: the body's first JSON value read into the named fields as Go reads it into a struct
 * with DisallowUnknownFields (names matched exactly, else case-insensitively; an unknown one, or a
 * value of the wrong type, fails; null leaves a field out). undefined where Go's Decode fails.
 */
export const strictDecode = (
  text: string,
  fields: Readonly<Record<string, FieldKind>>
): Record<string, unknown> | undefined => {
  if (tooDeep(text)) return undefined
  try {
    return decodeFields(decodeFirst(text), fields)
  } catch (e) {
    if (e instanceof DecodeError || e instanceof SyntaxError) return undefined
    throw e
  }
}

/**
 * OnlyFields: a JSON object whose members other than "action" are all in fields and none is null
 * (zod's strict, non-nullable objects).
 */
export const onlyFields = (text: string, ...fields: ReadonlyArray<string>): boolean => {
  let m: unknown
  if (tooDeep(text)) return false
  try {
    m = JSON.parse(text)
  } catch {
    return false
  }
  // json.Unmarshal into a map: null leaves it nil, with no members; anything else but an object fails.
  if (m === null) return true
  if (typeof m !== "object" || Array.isArray(m)) return false
  for (const [k, v] of Object.entries(m)) {
    if (k !== "action" && (!fields.includes(k) || v === null)) return false
  }
  return true
}
