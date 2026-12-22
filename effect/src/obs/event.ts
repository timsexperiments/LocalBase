// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Event sanitizing (internal/obs/event.go, itself ported from logging.ts createLogEvent): every event
 * the sink writes satisfies the TS logEventSchema, so `local-base logs` from any build reads files
 * written by the others.
 *
 * The patterns are Go's RE2 ones. `\s` is spelled out as RE2's ASCII set (JavaScript's also matches
 * Unicode spaces), and the case-insensitive ones use the `u` flag, which folds case as RE2 does.
 */

export const MAX_MESSAGE = 2048
export const MAX_ATTRIBUTES = 32
export const MAX_ATTRIBUTE_VALUE = 512
export const MAX_EVENT_NAME = 128
export const MAX_COMPONENT = 64
export const MAX_REQUEST_ID = 128
export const REDACTED = "[REDACTED]"

export const CATEGORIES: ReadonlyArray<string> = ["gateway", "http", "runtime", "service", "logging"]
export const RUNTIMES: ReadonlyArray<string> = ["gateway", "llm", "stt", "tts", "image", "video", "service", "cli"]

/** Routes TS recognizes in http.path (route-dispatch.ts gatewayHttpRoutes). */
export const API_ROUTES: ReadonlyArray<string> = [
  "/_localbase/computer-name",
  "/_localbase/default-chat-models",
  "/_localbase/default-model",
  "/_localbase/host",
  "/_localbase/local-sessions",
  "/_localbase/model-context",
  "/_localbase/placement-state",
  "/_localbase/runs",
  "/_localbase/runs/{rest}",
  "/_localbase/update",
  "/_localbase/usage",
  "/_localbase/voices/",
  "/openapi.json",
  "/health",
  "/health/ready",
  "/_localbase/instance",
  "/_localbase/access-management",
  "/_localbase/api-keys",
  "/_localbase/model-management",
  "/_localbase/model-discovery",
  "/_localbase/hf-token",
  "/_localbase/voices",
  "/_localbase/voices/{voice_id}",
  "/_localbase/voices/{voice_id}/audio",
  "/_localbase/models",
  "/_localbase/models/{model_id}",
  "/v1/models",
  "/v1/models/{model}",
  "/v1/responses",
  "/v1/chat/completions",
  "/v1/embeddings",
  "/v1/decisions",
  "/v1/systemone",
  "/v1/audio/transcriptions",
  "/v1/audio/translations",
  "/v1/audio/speech",
  "/v1/images/generations",
  "/v1/images/edits",
  "/v1/videos",
  "/v1/videos/{job_id}",
  "/v1/videos/{job_id}/content",
  "/v1/videos/{job_id}/cancel"
]

export const UI_ROUTES: ReadonlyArray<string> = [
  "/",
  "/app",
  "/app/assets/{asset}",
  "/app/login",
  "/app/login/magic",
  "/app/logout",
  "/app/session",
  "/oidc/callback",
  "/github/callback",
  "/magic-link/callback"
]

/** RE2's `\s`: ASCII whitespace without `\v`. */
const S = "[\\t\\n\\f\\r ]"
const NOT_S = "\\t\\n\\f\\r "

export const sensitiveKey =
  /(?:authorization|bearer|api[-_. ]?key|token|secret|password|credential|cookie|hf[-_. ]?token)/iu
const contentKey = /(?:content|prompt|messages?|input|body|response|completion|output)/iu
const METRIC_KEYS: ReadonlyArray<string> = [
  "prompt_tokens",
  "completion_tokens",
  "total_tokens",
  "prompt_duration_ms",
  "predicted_duration_ms",
  "input_chars",
  "output_bytes"
]
const bearerRe = new RegExp(`\\bBearer${S}+[A-Za-z0-9._~+/-]+=*`, "giu")
const labeledSecretRe = new RegExp(
  `\\b(authorization|api[-_ ]?key|token|secret|password|hf[-_ ]?token)${S}*[:=]${S}*([^${NOT_S},;]+)`,
  "giu"
)
export const knownTokenRe =
  /\b(?:hf_[A-Za-z0-9_-]{8,}|lb_[A-Za-z0-9_-]{8,}|sk(?:-proj)?-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|AKIA[A-Z0-9]{16}|[A-Za-z0-9_-]*token[A-Za-z0-9_-]{12,})\b/giu
const knownTokenTest = new RegExp(knownTokenRe.source, "iu")
const cookieRe = new RegExp(`\\b(?:set-cookie|cookie)${S}*:${S}*[^\\r\\n]+`, "giu")
/**
 * A letter of a URL scheme (Go: urlCredentialRe, `([a-z][a-z0-9+.-]*://)[^@\s/]+@`), case folded as RE2's
 * (?i) and JS's /iu fold it (ſ, the Kelvin sign).
 */
const schemeLetter = (c: string): boolean => /^[a-z\u017f\u212a]$/iu.test(c)
const schemeChar = (c: string): boolean => schemeLetter(c) || /^[0-9+.-]$/.test(c)
const userEnd = (c: string): boolean => c === "@" || c === "/" || "\t\n\f\r ".includes(c)

/**
 * urlCredentialRe.ReplaceAllString(s, "$1[REDACTED]@") in linear time. JS's backtracking makes the pattern
 * quadratic on a long run of letters (200 KiB of a backend's error took seconds; RE2 is linear). A
 * match can only start at the first letter of the scheme-character run just before "://", and from
 * there it is fixed, so the leftmost matches are found in one pass.
 */
export const redactUrlCredentials = (s: string): string => {
  if (!s.includes("://")) return s
  let out = ""
  let cursor = 0
  let i = 0
  while (i < s.length) {
    if (!schemeChar(s[i] ?? "")) {
      i++
      continue
    }
    let j = i
    while (j < s.length && schemeChar(s[j] ?? "")) j++
    let start = i
    while (start < j && !schemeLetter(s[start] ?? "")) start++
    if (start < j && s.startsWith("://", j)) {
      let k = j + 3
      while (k < s.length && !userEnd(s[k] ?? "")) k++
      if (k > j + 3 && s[k] === "@") {
        out += s.slice(cursor, start) + s.slice(start, j + 3) + "[REDACTED]@"
        cursor = k + 1
        i = k + 1
        continue
      }
    }
    i = j
  }
  return out + s.slice(cursor)
}
const urlQuerySecretRe = new RegExp(
  `([?&](?:access_token|api[-_]?key|authorization|token|secret|password)=)[^&#${NOT_S}]*`,
  "giu"
)
const embeddedContent = new RegExp(
  `["']?(?:content|prompt|messages?|input|body|response|completion|output)["']?${S}*[:=]`,
  "iu"
)
const ansiRe = /\x1b\[[0-9;]*[A-Za-z]/g
const attrKeyRe = /^[a-z][a-z0-9_.-]*$/iu
export const requestIdRe = /^[A-Za-z0-9._:-]+$/

/** Go's len(s): the UTF-8 length. */
export const byteLength = (s: string): number => Buffer.byteLength(s, "utf8")

/** BoundedText redacts credentials and request content and bounds the length (in code points). */
export const boundedText = (input: string, max: number): string => {
  let s = input.replace(ansiRe, "")
  if (embeddedContent.test(s)) return "[REDACTED REQUEST OR MODEL CONTENT]"
  s = s.replace(bearerRe, "Bearer [REDACTED]")
  s = s.replace(labeledSecretRe, "$1=[REDACTED]")
  s = s.replace(cookieRe, "cookie: [REDACTED]")
  s = redactUrlCredentials(s)
  s = s.replace(urlQuerySecretRe, "$1[REDACTED]")
  s = s.replace(knownTokenRe, REDACTED)
  const runes = Array.from(s)
  if (runes.length > max) return runes.slice(0, max - 1).join("") + "…"
  return s
}

/** Removes what {@link boundedText} removes before it looks for anything to redact. */
export const stripAnsi = (s: string): string => s.replace(ansiRe, "")

/** Go's unicode.ToLower, one code point to one code point. */
const lowerCase = (s: string): string => {
  let out = ""
  for (const ch of s) {
    const lower = ch.toLowerCase()
    out += Array.from(lower).length === 1 ? lower : ch
  }
  return out
}

const trimChars = (s: string, chars: string, left: boolean, right: boolean): string => {
  let a = 0
  let b = s.length
  while (left && a < b && chars.includes(s[a] ?? "")) a++
  while (right && b > a && chars.includes(s[b - 1] ?? "")) b--
  return s.slice(a, b)
}

const normalize = (input: string, allowed: RegExp, max: number, fallback: string): string => {
  let s = lowerCase(input.replace(ansiRe, "").trim())
  s = s.replace(allowed, "-")
  s = trimChars(s, "._-", true, true)
  if (s.length > max) s = trimChars(s.slice(0, max), "._-", false, true)
  const first = s.charCodeAt(0)
  if (s === "" || first < 0x61 || first > 0x7a) return fallback
  return s
}

const eventNameInvalid = /[^a-z0-9._-]+/g
const componentInvalid = /[^a-z0-9]+/g

export const eventName = (s: string): string => normalize(s, eventNameInvalid, MAX_EVENT_NAME, "localbase.event")

export const componentName = (s: string): string =>
  normalize(s.replaceAll(".", "-"), componentInvalid, MAX_COMPONENT, "localbase")

const toFloat = (v: unknown): number | undefined =>
  typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : undefined

/** The sanitized key and value for an attribute, or undefined to drop it. */
export const attribute = (key: string, v: unknown): readonly [string, unknown] | undefined => {
  if (!attrKeyRe.test(key) || byteLength(key) > 64) return undefined
  const k = key.toLowerCase()
  if (METRIC_KEYS.includes(k)) {
    const f = toFloat(v)
    if (f !== undefined && f >= 0 && Number.isFinite(f)) return [k, typeof v === "bigint" ? f : v]
    return [k, REDACTED]
  }
  if (sensitiveKey.test(key) || contentKey.test(key)) return [k, REDACTED]
  if (typeof v === "string") return [k, boundedText(v, MAX_ATTRIBUTE_VALUE)]
  if (typeof v === "boolean") return [k, v]
  const f = toFloat(v)
  if (f !== undefined) return Number.isFinite(f) ? [k, f] : undefined
  return undefined
}

/** Replaces values whose keys name credentials or request content. */
export const redact = (key: string, v: unknown): unknown => attribute(key, v)?.[1] ?? REDACTED

/**
 * Maps a route label to a name TS recognizes. Pages of the server-rendered UI are recorded as "/app"
 * (the UI shell route in TS), with the page itself returned beside it.
 */
export const canonicalRoute = (path: string): { readonly route: string; readonly uiPage: string } => {
  if (API_ROUTES.includes(path) || UI_ROUTES.includes(path)) return { route: path, uiPage: "" }
  if (
    path === "/_localbase/backends" ||
    path === "/_localbase/model-backend" ||
    path === "/_localbase/model-imports" ||
    path === "/_localbase/auth-profiles"
  ) {
    // Go-only model APIs, recorded under the TS model-management route.
    return { route: "/_localbase/model-management", uiPage: path }
  }
  if (path.startsWith("/app/static/")) return { route: "/app/assets/{asset}", uiPage: "" }
  if (path === "/app/" || path.startsWith("/app/")) return { route: "/app", uiPage: path }
  return { route: "unmatched-route", uiPage: "" }
}

export const safeRequestId = (id: string): string => {
  if (
    id === "" ||
    byteLength(id) > MAX_REQUEST_ID ||
    !requestIdRe.test(id) ||
    sensitiveKey.test(id) ||
    knownTokenTest.test(id)
  ) {
    return ""
  }
  return id
}

/** A valid category derived from an event name. */
export const categoryFor = (event: string): string => {
  const dot = event.indexOf(".")
  const prefix = dot < 0 ? event : event.slice(0, dot)
  switch (prefix) {
    case "http":
      return "http"
    case "runtime":
    case "inference":
    case "memory":
    case "models":
      return "runtime"
    case "service":
      return "service"
    case "logging":
      return "logging"
  }
  return "gateway"
}
