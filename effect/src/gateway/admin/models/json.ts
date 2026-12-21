// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The answers model management writes, as Go's encoding/json writes them: a struct's fields in the
 * order they are declared, a map's keys sorted by bytes ({@link sorted}), and values another package
 * already encodes as Go does ({@link Raw}) passed through as they are.
 */
import { HttpServerResponse } from "effect/http"
import { marshal } from "../../../obs/json.ts"
import { compareBytes } from "../../../structuredoutput/gojson.ts"
import * as ApiError from "../../httpx/errors.ts"

/** JSON text written by another package's codec, written as it is. */
export class Raw {
  constructor(readonly text: string) {}
}

/** A value whose text is already Go's. */
export const raw = (text: string): Raw => new Raw(text)

/**
 * The JSON text of v: a {@link Raw} as it is, an array element by element, an object's own fields in
 * the order they were set (a field holding undefined is left out, as omitempty leaves it), anything
 * else as json.Marshal writes it.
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

/** A Go map: the same fields, with the keys sorted by bytes as json.Marshal sorts a map's. */
export const sorted = (m: Readonly<Record<string, unknown>>): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(m).sort(compareBytes)) out[k] = m[k]
  return out
}

/** Every object of a decoded JSON value turned into a Go map: json.Unmarshal into any, then Marshal. */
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

/**
 * The headers one request's answer carries, whatever it turns out to be: Go's handlers set
 * Cache-Control (or Connection) on the writer before deciding, and the error answers keep it.
 */
export class Reply {
  readonly headers: Record<string, string> = {}

  set(name: string, value: string): this {
    this.headers[name.toLowerCase()] = value
    return this
  }

  /** httpx.JSON: v with status, json.Encoder's text with its newline. */
  json(status: number, v: unknown): HttpServerResponse.HttpServerResponse {
    return HttpServerResponse.text(encode(v) + "\n", {
      status,
      headers: this.headers,
      contentType: "application/json"
    })
  }

  /** httpx.NoStore: json, never stored. */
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

  /** A status with no body (Go's bare WriteHeader). */
  empty(status: number): HttpServerResponse.HttpServerResponse {
    return HttpServerResponse.empty({ status, headers: this.headers })
  }
}
