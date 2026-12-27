// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What the admin handlers answer with. */
import { HttpServerResponse } from "effect/http"
import * as ApiError from "../httpx/errors.ts"

/** The headers a handler set before its answer, kept on an error answer too. */
export type Headers = Readonly<Record<string, string>>

/** An ApiError answered after the handler set headers of its own (the error's headers win). */
export const fail = (e: ApiError.ApiError, headers: Headers = {}): HttpServerResponse.HttpServerResponse =>
  ApiError.toResponse(
    new ApiError.ApiError({
      status: e.status,
      type: e.type,
      code: e.code,
      message: e.message,
      param: e.param,
      headers: { ...headers, ...e.headers }
    })
  )

/** An invalid_request_error envelope with its own status, code and message. */
export const error = (
  status: number,
  code: string,
  message: string,
  param?: string,
  headers: Headers = {}
): HttpServerResponse.HttpServerResponse =>
  fail(new ApiError.ApiError({ status, type: "invalid_request_error", code, message, param }), headers)

/** A bare status with headers and no body. */
export const bare = (status: number, headers: Headers = {}) => HttpServerResponse.empty({ status, headers })
