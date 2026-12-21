// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A chat run's body (internal/gateway/runs/exec.go readRunBody): the client's JSON object, made to
 * stream with usage. Go reads it with httpx.ReadJSON, whose decoder keeps numbers as json.Number, and
 * writes it back with json.Marshal, so every number reaches /v1 as the client wrote it (`1.0`, a seed
 * past 2^53, `1e400`). JSON.parse would round them, so each number is carried through as a marked
 * string and written back as its own text.
 */
import { randomBytes } from "node:crypto"
import { marshalSorted } from "../../obs/json.ts"
import * as ApiError from "../httpx/errors.ts"
import { decodeBody, typeName } from "../httpx/json.ts"

/** A JSON number, as the grammar has it: the longest one that starts where it is tried. */
const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y

/**
 * markNumbers: text with each number outside a string replaced by a string of mark and the number's
 * text. Valid JSON stays valid with the same shape; for text that is not, nothing is promised.
 */
export const markNumbers = (text: string, mark: string): string => {
  let out = ""
  let last = 0
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (inString) {
      if (c === 0x5c) i++
      else if (c === 0x22) inString = false
      continue
    }
    if (c === 0x22) {
      inString = true
      continue
    }
    if (c !== 0x2d && (c < 0x30 || c > 0x39)) continue
    NUMBER.lastIndex = i
    const m = NUMBER.exec(text)
    if (m === null) continue
    out += text.slice(last, i) + '"' + mark + m[0] + '"'
    i += m[0].length - 1
    last = i + 1
  }
  return out + text.slice(last)
}

/**
 * streamingChatBody: the body as ReadJSON reads it (400 for anything but one JSON value, the request
 * schema's 400 for one that is not an object), with stream and stream_options.include_usage set,
 * written as json.Marshal writes the map: keys sorted, numbers as they came.
 */
export const streamingChatBody = (text: string): string | ApiError.ApiError => {
  const decoded = decodeBody(text)
  if (decoded === undefined) return ApiError.invalidJson()
  const v = decoded.value
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    return ApiError.validationFailed("Validation failed: : Invalid input: expected object, received " + typeName(v))
  }
  // Fresh each time, so no text the client sends can pass for a marked number.
  const mark = "lbnum" + randomBytes(16).toString("hex") + ":"
  const marked = decodeBody(markNumbers(text, mark))?.value
  const obj = (typeof marked === "object" && marked !== null ? marked : {}) as Record<string, unknown> // an object, as v is
  obj["stream"] = true
  const given = obj["stream_options"]
  const opts: Record<string, unknown> =
    typeof given === "object" && given !== null && !Array.isArray(given) ? { ...given } : {}
  opts["include_usage"] = true
  obj["stream_options"] = opts
  return marshalSorted(obj).replace(new RegExp(`"${mark}([-+.0-9eE]+)"`, "g"), "$1")
}
