// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The model a run's body names, for the indicator. */
import { isObject } from "../../shared/guards.ts"
import { utf8Text } from "../httpx/encode.ts"
import { decodeBody } from "../httpx/json.ts"
import { readMultipart } from "../httpx/multipart.ts"

const MAX_MODEL_BYTES = 256

/** The body's "model" (JSON or a form field); "" means the route's active model. */
export const requestModel = (contentType: string, body: Uint8Array): string => {
  const form = readMultipart(contentType, body)
  if ("form" in form) {
    const part = form.form.get("model")?.find((p) => !p.isFile)
    return part?.value.slice(0, MAX_MODEL_BYTES).trim() ?? ""
  }
  const value = decodeBody(utf8Text(body))?.value
  return isObject(value) && typeof value["model"] === "string" ? value["model"] : ""
}
