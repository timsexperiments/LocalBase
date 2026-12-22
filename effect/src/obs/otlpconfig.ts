// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** OTLP endpoint and header settings, validated as otel-config.ts does (internal/obs/otlpconfig.go). */
import { Data, Result } from "effect"
import { quoted } from "../termsafe/termsafe.ts"
import { byteLength } from "./event.ts"
import { parse, pathUnescapeBytes, toStringWithHost, whatwgHost } from "./url.ts"

export const CREDENTIALS_PROBLEM =
  "must not contain credentials, query parameters, or a fragment; use OTLP headers for authentication"

/** A problem with an OTLP/HTTP base endpoint, or "". */
export const validateEndpoint = (v: string): string => {
  const u = parse(v)
  if (u === undefined || u.scheme === "" || u.host === "" || byteLength(v) > 2048) return "Invalid URL"
  if (u.scheme !== "http" && u.scheme !== "https") return "must use http or https"
  if (u.hasUser || u.rawQuery !== "" || u.fragment !== "" || v.includes("?") || v.includes("#")) {
    return CREDENTIALS_PROBLEM
  }
  return ""
}

/** The endpoint without anything sensitive, or "". */
export const sanitizedEndpoint = (v: string): string => {
  if (v === "" || validateEndpoint(v) !== "") return ""
  const u = parse(v)
  if (u === undefined) return ""
  // WHATWG URL serialization, as TS reports it: an empty path is "/".
  return u.scheme + "://" + whatwgHost(u) + (u.path === "" ? "/" : u.path)
}

/** Appends /v1/<signal> to a base endpoint's path. */
export const signalEndpoint = (base: string, signal: string): string => {
  const u = parse(base)
  if (u === undefined) return ""
  const path = u.path.replace(/\/+$/, "") + "/v1/" + signal
  return toStringWithHost(u, whatwgHost(u), path)
}

const headerNameRe = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const headerCtrlRe = /[\x00-\x08\x0a-\x1f\x7f]/
const TRANSPORT_OWNED = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "content-type",
  "expect",
  "host",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade"
])

/** Go's strings.TrimSpace: Unicode White_Space at both ends (not the BOM JavaScript's trim takes). */
const GO_SPACE = "[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]"
const leadingSpace = new RegExp(`^${GO_SPACE}+`)
const trailingSpace = new RegExp(`${GO_SPACE}+$`)

export const trimWhitespace = (s: string): string => s.replace(leadingSpace, "").replace(trailingSpace, "")

/** A header list that doesn't parse; the message is the one TS prints. */
export class HeaderError extends Data.TaggedError("HeaderError")<{ readonly message: string }> {}

const fail = (message: string) => new HeaderError({ message })

/**
 * Parses `key=value,...` OTLP exporter headers (values may be percent-encoded). Names are
 * lowercased.
 */
const parseHeadersOrThrow = (v: string): Record<string, string> => {
  const out: Record<string, string> = {}
  if (trimWhitespace(v) === "") return out
  if (byteLength(v) > 8192) throw fail("OTLP headers are too long.")
  for (const entry of v.split(",")) {
    const sep = entry.indexOf("=")
    if (sep < 1) throw fail("OTLP headers must use key=value.")
    let name = trimWhitespace(entry.slice(0, sep))
    if (byteLength(name) > 128 || !headerNameRe.test(name)) {
      throw fail(`OTLP header name ${quoted(name)} is invalid.`)
    }
    name = name.toLowerCase()
    if (Object.hasOwn(out, name)) throw fail(`OTLP header ${name} is duplicated.`)
    if (TRANSPORT_OWNED.has(name)) throw fail(`OTLP header ${name} is managed by the transport.`)
    const bytes = pathUnescapeBytes(trimWhitespace(entry.slice(sep + 1)))
    if (bytes === undefined) throw fail(`OTLP header ${name} is not valid percent-encoding.`)
    const decoded = new TextDecoder().decode(bytes)
    if (bytes.length === 0 || bytes.length > 4096 || headerCtrlRe.test(decoded)) {
      throw fail(`OTLP header ${name} has an invalid value.`)
    }
    Object.defineProperty(out, name, { value: decoded, enumerable: true, writable: true, configurable: true })
  }
  return out
}

export const parseHeaders = (v: string): Result.Result<Record<string, string>, HeaderError> => {
  try {
    return Result.succeed(parseHeadersOrThrow(v))
  } catch (e) {
    if (e instanceof HeaderError) return Result.fail(e)
    throw e
  }
}
