// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The JSON model management answers with: fields in the order they are set, maps with sorted keys
 * ({@link sorted}), and already-encoded values ({@link Raw}) passed through.
 */
import { HttpServerResponse } from "effect/http"
import { marshal } from "../../../shared/json.ts"
import type { Refused } from "../../../shared/refusal.ts"
import * as ApiError from "../../httpx/errors.ts"
import { compareBytes } from "../../../shared/order.ts"

/** JSON text written by another module's codec, written as it is. */
export class Raw {
  constructor(readonly text: string) {}
}

export const raw = (text: string): Raw => new Raw(text)

/**
 * The JSON text of v: a {@link Raw} as it is, arrays and objects member by member (an undefined field is
 * left out), anything else as marshal writes it.
 */
export const encode = (v: unknown): string => {
  if (v instanceof Raw) return v.text
  if (Array.isArray(v)) return "[" + v.map((x) => (x === undefined ? "null" : encode(x))).join(",") + "]"
  if (typeof v === "object" && v !== null) {
    const fields: Array<string> = []
    for (const [k, x] of Object.entries(v)) {
      if (x !== undefined) fields.push(marshal(k) + ":" + encode(x))
    }
    return "{" + fields.join(",") + "}"
  }
  return v === undefined ? "null" : marshal(v)
}

/** The same fields, with the keys sorted by bytes. */
export const sorted = (m: Readonly<Record<string, unknown>>): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(m).sort(compareBytes)) out[k] = m[k]
  return out
}

/** Every object of a decoded value with its keys sorted. */
export const sortedDeep = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(sortedDeep)
  if (typeof v === "object" && v !== null && !(v instanceof Raw)) {
    const out: Record<string, unknown> = {}
    const o = v as Record<string, unknown> // a plain decoded object
    for (const k of Object.keys(o).sort(compareBytes)) out[k] = sortedDeep(o[k])
    return out
  }
  return v
}

/** The headers one request's answer carries, whatever it turns out to be, errors included. */
export class Reply {
  readonly headers: Record<string, string> = {}

  set(name: string, value: string): this {
    this.headers[name.toLowerCase()] = value
    return this
  }

  /** v as JSON with status. */
  json(status: number, v: unknown): HttpServerResponse.HttpServerResponse {
    return HttpServerResponse.text(encode(v), {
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

  /** httpx.Error: an envelope with the given status, type, code and message. */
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
