// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A chat run's body: the client's request, made to stream with usage so partial output always exists. */
import { isObject } from "../../shared/guards.ts"
import * as ApiError from "../httpx/errors.ts"
import { decodeBody } from "../httpx/json.ts"
import { typeName } from "../../shared/guards.ts"

export const streamingChatBody = (text: string): string | ApiError.ApiError => {
  const decoded = decodeBody(text)
  if (decoded === undefined) return ApiError.invalidJson()
  const request = decoded.value
  if (!isObject(request)) {
    return ApiError.validationFailed(
      "Validation failed: : Invalid input: expected object, received " + typeName(request)
    )
  }
  const options = isObject(request["stream_options"]) ? request["stream_options"] : {}
  return JSON.stringify({ ...request, stream: true, stream_options: { ...options, include_usage: true } })
}
