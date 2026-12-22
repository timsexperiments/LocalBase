// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Answers of the API the pages call in-process, and how they fail. */
import { STATUS_CODES } from "node:http"
import { Data } from "effect"
import { field, parseJSON, record, str } from "./json.ts"

export interface APIResult {
  readonly status: number
  readonly headers?: Headers | undefined
  readonly body: Uint8Array
}

/** A non-2xx answer. `message` is for the person; `detail` is the error object. */
export class ApiError extends Data.TaggedError("ApiError")<{
  readonly status: number
  readonly code: string
  readonly message: string
  readonly detail: Readonly<Record<string, unknown>>
}> {}

export const unloadingMessage = "This model is being unloaded. Try again in a moment."

/** The message of an error answer ("" for one that needs none). */
export const apiErrorMessage = (res: APIResult): string => {
  const error = record(field(parseJSON(res.body), "error"))
  if (error.code === "model_unloading") return unloadingMessage
  if (str(error.message) !== "") return str(error.message)
  return res.status >= 400 ? (STATUS_CODES[res.status] ?? "") : ""
}

export const apiFailure = (res: APIResult): ApiError => {
  const detail = record(field(parseJSON(res.body), "error"))
  return new ApiError({
    status: res.status,
    code: str(detail.code),
    message: apiErrorMessage(res) || `Request failed (${res.status}). Try again.`,
    detail
  })
}
