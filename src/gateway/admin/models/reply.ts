// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Model management's answers. */
import { HttpServerResponse } from "effect/http"
import { marshal } from "../../../shared/json.ts"
import type { Refused } from "../../../shared/refusal.ts"
import * as ApiError from "../../httpx/errors.ts"

/** The headers one request's answer carries, whatever it turns out to be, errors included. */
export class Reply {
  readonly headers: Record<string, string> = {}

  set(name: string, value: string): this {
    this.headers[name.toLowerCase()] = value
    return this
  }

  /** v as JSON with status. */
  json(status: number, v: unknown): HttpServerResponse.HttpServerResponse {
    return HttpServerResponse.text(marshal(v), {
      status,
      headers: this.headers,
      contentType: "application/json"
    })
  }

  noStore(status: number, v: unknown): HttpServerResponse.HttpServerResponse {
    return this.set("Cache-Control", "no-store").json(status, v)
  }

  /** The error envelope, with this answer's headers under the error's own. */
  error(e: ApiError.ApiError): HttpServerResponse.HttpServerResponse {
    return ApiError.toResponse(
      new ApiError.ApiError({
        status: e.status,
        type: e.type,
        code: e.code,
        message: e.message,
        param: e.param,
        headers: { ...this.headers, ...e.headers }
      })
    )
  }

  /** An error envelope with the given status, type, code and message. */
  fail(status: number, type: string, code: string, message: string, param?: string) {
    return this.error(new ApiError.ApiError({ status, type, code, message, param }))
  }

  /** An operation's refusal. */
  refused(e: Refused) {
    const type = e.status === 429 ? "rate_limit_error" : "invalid_request_error"
    return this.fail(e.status, type, e.code, e.message, e.param)
  }

  empty(status: number): HttpServerResponse.HttpServerResponse {
    return HttpServerResponse.empty({ status, headers: this.headers })
  }
}
