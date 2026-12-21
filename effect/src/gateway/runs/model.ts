// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The model a run's body names, for the indicator (internal/gateway/runs/http.go's requestModel). */
import { utf8Text } from "../httpx/gojson.ts"
import { parseMediaType } from "../httpx/mediatype.ts"
import { MAX_FORM_PARTS, MultipartError, Reader } from "../httpx/multipart.ts"

/** Go's unicode.IsSpace, for strings.TrimSpace. */
const GO_SPACE = "[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]"
const TRIM = new RegExp(`^${GO_SPACE}+|${GO_SPACE}+$`, "gu")

const trimSpace = (s: string): string => s.replace(TRIM, "")

/** json.Unmarshal into struct{ Model string }: the last "model" member (any case) that is a text. */
const jsonModel = (body: Uint8Array): string => {
  let v: unknown
  try {
    v = JSON.parse(utf8Text(body))
  } catch {
    return ""
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return ""
  let model = ""
  for (const [k, x] of Object.entries(v)) {
    if (k.toLowerCase() === "model" && typeof x === "string") model = x
  }
  return model
}

/**
 * requestModel: the body's "model" (JSON or a multipart field), for the indicator; "" means the
 * route's active model. A form is read part by part, at most MAX_FORM_PARTS of them, and only the
 * first 256 bytes of the model's value.
 */
export const requestModel = (contentType: string, body: Uint8Array): string => {
  const mt = parseMediaType(contentType)
  if (mt.mediatype !== "multipart/form-data") return jsonModel(body)
  const r = new Reader(body, mt.params?.get("boundary") ?? "")
  try {
    for (let i = 0; i < MAX_FORM_PARTS; i++) {
      const p = r.nextPart()
      if (p === undefined) return ""
      const disposition = parseMediaType(p.header.get("Content-Disposition")?.[0] ?? "")
      const params = disposition.error === undefined ? disposition.params : undefined
      const name = disposition.mediatype === "form-data" ? (params?.get("name") ?? "") : ""
      const filename = params?.get("filename") ?? ""
      if (name === "model" && filename === "") return trimSpace(utf8Text(p.body.subarray(0, 256)))
    }
  } catch (e) {
    if (e instanceof MultipartError) return ""
    throw e
  }
  return ""
}
