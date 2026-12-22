// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The management routes' own error shape, `{"error":{"code","message"}}`, never stored. */
import { Data, Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { json } from "./errors.ts"
import { utf8Text } from "./encode.ts"
import { decodeBody, readBounded } from "./json.ts"
import { isObject } from "../../shared/guards.ts"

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

/** JSON that is never stored. */
export const noStore = (
  status: number,
  v: unknown,
  headers: Readonly<Record<string, string>> = {}
): HttpServerResponse.HttpServerResponse => json(status, v, { ...headers, "cache-control": "no-store" })

/** A management error with the caller's own message. */
export const managementErrorMessage = (status: number, code: string, message: string) =>
  noStore(status, { error: { code, message } })

/** A management error with the message {@link MANAGEMENT_MESSAGES} gives its code. */
export const managementError = (status: number, code: string) =>
  managementErrorMessage(status, code, MANAGEMENT_MESSAGES[code] ?? "")

/** The most a management request's body may hold. */
export const MAX_MANAGEMENT_BODY = 64 * 1024

/** The text is exactly one JSON value, within the nesting limit. */
export const validJSON = (text: string): boolean => decodeBody(text) !== undefined

/** A management body that was refused: its status and code, answered by {@link managementFailureResponse}. */
export class ManagementBodyError extends Data.TaggedError("ManagementBodyError")<{
  readonly status: 400 | 413 | 499
  readonly code: "validation_failed" | "payload_too_large" | "request_aborted"
}> {}

export const managementFailureResponse = (e: ManagementBodyError): HttpServerResponse.HttpServerResponse =>
  managementError(e.status, e.code)

const tooLarge = () => new ManagementBodyError({ status: 413, code: "payload_too_large" })
const invalid = () => new ManagementBodyError({ status: 400, code: "validation_failed" })

/** The request's body: valid JSON within {@link MAX_MANAGEMENT_BODY}. */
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

/** A JSON object whose members other than "action" are all in fields and none is null. */
export const onlyFields = (text: string, ...fields: ReadonlyArray<string>): boolean => {
  const body = decodeBody(text)?.value
  return (
    isObject(body) &&
    Object.entries(body).every(([name, v]) => name === "action" || (fields.includes(name) && v !== null))
  )
}
