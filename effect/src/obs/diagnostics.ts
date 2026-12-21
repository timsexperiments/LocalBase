// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A stored event re-redacted for a diagnostics bundle (internal/obs/diagnostics.go, TS
 * redactLogEventForDiagnostics).
 *
 * A bundle exists to be shared, so it doesn't say who it came from: request ids, HTTP and trace
 * details are dropped, text is redacted again, identifiers that needed redaction fall back to fixed
 * names, and attributes that name a person, what they called a key or where they keep their files
 * go. A home directory or an address anywhere in the text is replaced. The result keeps the TS key
 * order.
 */
import { Data, Result } from "effect"
import { parse, type JsonParseError } from "../jsjson/jsjson.ts"
import {
  attribute,
  boundedText,
  MAX_ATTRIBUTES,
  MAX_COMPONENT,
  MAX_EVENT_NAME,
  MAX_MESSAGE,
  REDACTED
} from "./event.ts"

const IDENTIFYING_ATTRIBUTES = ["root", "auth_principal_id", "auth_principal_name", "actor_id", "target_id"]

const homeDirRe = /(\/Users|\/home)\/[^/\t\n\f\r "':]+/g
const addressRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g

/** Takes a person's home directory and any address out of text. */
const withoutIdentity = (s: string): string => s.replace(homeDirRe, "$1/<someone>").replace(addressRe, "<address>")

type Obj = Record<string, unknown>

const isObject = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v)

/** An own property, or null where Go's jsjson.Object has none. */
const get = (o: Obj, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : null)

/** Not an object: what DiagnosticsEvent refuses. */
export class NotAnEventError extends Data.TaggedError("NotAnEventError")<{}> {
  override get message() {
    return "not an event"
  }
}

export const diagnosticsEvent = (raw: string): Result.Result<Obj, JsonParseError | NotAnEventError> => {
  const parsed = parse(raw)
  if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
  const input = parsed.success
  if (!isObject(input)) return Result.fail(new NotAnEventError())
  const str = (k: string): string => {
    const v = get(input, k)
    return typeof v === "string" ? v : ""
  }
  const identifier = (value: string, fallback: string, max: number): string => {
    const r = boundedText(value, max)
    return r.includes(REDACTED) ? fallback : r
  }
  const out: Obj = {}
  for (const k of ["schemaVersion", "id", "timestamp", "severity"]) out[k] = get(input, k)
  out["eventName"] = identifier(str("eventName"), "diagnostics.event", MAX_EVENT_NAME)
  out["category"] = get(input, "category")
  out["component"] = identifier(str("component"), "diagnostics", MAX_COMPONENT)
  out["runtime"] = get(input, "runtime")
  out["message"] = withoutIdentity(boundedText(str("message"), MAX_MESSAGE))
  const e = get(input, "error")
  if (isObject(e)) {
    const msg = get(e, "message")
    out["error"] = { message: withoutIdentity(boundedText(typeof msg === "string" ? msg : "", MAX_MESSAGE)) }
  }
  const attrs = get(input, "attributes")
  if (isObject(attrs)) {
    const clean: Obj = {}
    let n = 0
    for (const k of Object.keys(attrs)) {
      if (n >= MAX_ATTRIBUTES) break
      if (IDENTIFYING_ATTRIBUTES.includes(k.toLowerCase())) continue
      const a = attribute(k, get(attrs, k))
      if (a === undefined) continue
      const [key, val] = a
      if (!Object.hasOwn(clean, key)) n++
      clean[key] = typeof val === "string" ? withoutIdentity(val) : val
    }
    out["attributes"] = clean
  }
  return Result.succeed(out)
}
