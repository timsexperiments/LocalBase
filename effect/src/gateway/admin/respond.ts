// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What the admin handlers answer with, as Go writes it: httpx.JSON of a map (its keys sorted, as
 * json.Marshal sorts a map's), and httpx.Error with the headers the handler set before it.
 */
import { HttpServerResponse } from "effect/http"
import { compareBytes } from "../../structuredoutput/gojson.ts"
import * as ApiError from "../httpx/errors.ts"

/** The headers a handler set before its answer, which Go's ResponseWriter keeps. */
export type Headers = Readonly<Record<string, string>>

/** A Go map[string]any: its top-level keys in byte order. Nested values keep their own order. */
export const goMap = (o: Readonly<Record<string, unknown>>): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(o).sort(compareBytes)) {
    Object.defineProperty(out, k, { value: o[k], enumerable: true, writable: true, configurable: true })
  }
  return out
}

/** httpx.JSON of a map. */
export const jsonMap = (status: number, o: Readonly<Record<string, unknown>>, headers: Headers = {}) =>
  ApiError.json(status, goMap(o), headers)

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

/** httpx.Error: an envelope with its own status, code and message. */
export const error = (
  status: number,
  code: string,
  message: string,
  param?: string,
  headers: Headers = {}
): HttpServerResponse.HttpServerResponse =>
  fail(new ApiError.ApiError({ status, type: "invalid_request_error", code, message, param }), headers)

/** A bare status with headers and no body (Go's WriteHeader alone). */
export const bare = (status: number, headers: Headers = {}) => HttpServerResponse.empty({ status, headers })
