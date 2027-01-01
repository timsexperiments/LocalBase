// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Event sanitizing: every event the sink writes satisfies the reader's schema (schema.ts).
 * `\s` is spelled out as ASCII whitespace so the patterns don't treat Unicode spaces as separators.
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

/** Route labels allowed in http.path. */
export const API_ROUTES: ReadonlyArray<string> = [
  "/_localbase/computer-name",
  "/_localbase/context-size",
  "/_localbase/default-chat-models",
  "/_localbase/default-model",
  "/_localbase/host",
  "/_localbase/local-sessions",
  "/_localbase/model-context",
  "/_localbase/placement-state",
  "/_localbase/research",
  "/_localbase/research/{id}",
  "/_localbase/research/{id}/start",
  "/_localbase/research/{id}/finish",
  "/_localbase/research/{id}/stop",
  "/_localbase/research/{id}/delivered",
  "/_localbase/runs",
  "/_localbase/runs/{rest}",
  "/_localbase/tools",
  "/_localbase/tools/ready",
  "/_localbase/tools/{id}",
  "/_localbase/tools/{id}/refresh",
  "/_localbase/tools/{id}/tool",
  "/_localbase/tools/{id}/call",
  "/_localbase/update",
  "/_localbase/usage",
  "/_localbase/voices/",
  "/_localbase/web-search",
  "/_localbase/web-search/query",
  "/_localbase/web-search/page",
  "/openapi.json",
  "/health",
  "/health/ready",
  "/metrics",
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
  "/magic-link/callback"
]

/** ASCII whitespace without `\v`. */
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
  `\\b(authorization|api[-_ ]?key|token|secret|password|hf[-_ ]?token)["']?${S}*[:=]${S}*["']?([^${NOT_S},;"'}]+)`,
  "giu"
)
export const knownTokenRe =
  /\b(?:hf_[A-Za-z0-9_-]{8,}|lb_[A-Za-z0-9_-]{8,}|sk(?:-proj)?-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|AKIA[A-Z0-9]{16}|[A-Za-z0-9_-]*token[A-Za-z0-9_-]{12,})\b/giu
const knownTokenTest = new RegExp(knownTokenRe.source, "iu")
const cookieRe = new RegExp(`\\b(?:set-cookie|cookie)${S}*:${S}*[^\\r\\n]+`, "giu")
// Case folding with /iu also accepts ſ and the Kelvin sign as scheme letters.
const schemeLetter = (c: string): boolean => /^[a-z\u017f\u212a]$/iu.test(c)
const schemeChar = (c: string): boolean => schemeLetter(c) || /^[0-9+.-]$/.test(c)
const userEnd = (c: string): boolean => c === "@" || c === "/" || "\t\n\f\r ".includes(c)

/**
 * Replaces the user info of every `scheme://user@` in one pass. A backtracking regex is quadratic on
 * a long run of letters, and backend errors can be hundreds of KiB.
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
/** Every query value: a signed URL's signature can be under any name. */
const urlQueryValueRe = new RegExp(`([?&][^=?&#${NOT_S}]+=)[^&#${NOT_S}]*`, "gu")
const embeddedContent = new RegExp(
  `["']?(?:content|prompt|messages?|input|body|response|completion|output)["']?${S}*[:=]`,
  "iu"
)
const ansiRe = /\x1b\[[0-9;]*[A-Za-z]/g
const attrKeyRe = /^[a-z][a-z0-9_.-]*$/iu
export const requestIdRe = /^[A-Za-z0-9._:-]+$/

/** The UTF-8 length. */
export const byteLength = (s: string): number => Buffer.byteLength(s, "utf8")

/** Redacts credentials and bounds the length (in code points), for text that can't hold request content. */
export const withoutCredentials = (input: string, max: number): string => {
  let s = input.replace(ansiRe, "")
  s = s.replace(bearerRe, "Bearer [REDACTED]")
  s = s.replace(labeledSecretRe, "$1=[REDACTED]")
  s = s.replace(cookieRe, "cookie: [REDACTED]")
  s = redactUrlCredentials(s)
  s = s.replace(urlQueryValueRe, "$1[REDACTED]")
  s = s.replace(knownTokenRe, REDACTED)
  const runes = Array.from(s)
  if (runes.length > max) return runes.slice(0, max - 1).join("") + "…"
  return s
}

/** Redacts credentials and request content and bounds the length (in code points). */
export const boundedText = (input: string, max: number): string =>
  embeddedContent.test(stripAnsi(input)) ? "[REDACTED REQUEST OR MODEL CONTENT]" : withoutCredentials(input, max)

const homeDirRe = /(\/Users|\/home|\b[A-Za-z]:\\Users)([/\\])[^/\\\t\n\f\r "':]+/g
const PATH_START =
  "(?:~[\\\\/]|/(?:Users|home|root|Volumes|private|var|tmp|mnt|media|srv|opt|data|run)/|\\b[A-Za-z]:[\\\\/](?!/))"
const quotedPathRe = new RegExp(`(["'\`])${PATH_START}[^"'\`\\n]*\\1`, "g")
/** Goes on past a space only when a separator follows, so the words after a path are kept. */
const barePathRe = new RegExp(`(?<![\\w.:/\\\\-])${PATH_START}(?:[^\\s"'\`()<>,;]| (?=[^\\s"'\`/\\\\]+[/\\\\]))*`, "g")
const urlPathRe = /(\bhttps?:\/\/[^\s/"'`<>?#]+)[/?#][^\s"'`<>]*/gi
const FILE_EXTENSION =
  "(?:gguf|ggml|safetensors|ckpt|pth?|bin|onnx|npz|zip|json|txt|pdf|wav|mp3|m4a|flac|ogg|opus|webm|mp4|mov|avi|png|jpe?g|webp|gif)"
const quotedFileRe = new RegExp(`(["'\`])[^"'\`\\n]*\\.${FILE_EXTENSION}\\1`, "gi")
/** A route such as /openapi.json is one segment, so it is kept. */
const bareFileRe = new RegExp(
  `(?<![^\\s"'\`()<>,;:])(?!/[^/\\s]+(?!\\S))[^\\s"'\`()<>,;:]+\\.${FILE_EXTENSION}\\b`,
  "gi"
)
const addressRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g

/** Text for anything that leaves this computer: no home directory and no email address. */
export const withoutIdentity = (s: string): string =>
  s.replace(homeDirRe, "$1$2<someone>").replace(addressRe, "<address>")

/** {@link withoutIdentity} for text sent with nobody reading it first: no file's name or path either. */
export const withoutPaths = (s: string): string =>
  s
    .replace(urlPathRe, "$1/<path>")
    .replace(quotedPathRe, "$1<path>$1")
    .replace(barePathRe, "<path>")
    .replace(quotedFileRe, "$1<file>$1")
    .replace(bareFileRe, "<file>")
    .replace(addressRe, "<address>")

/** Removes what {@link boundedText} removes before it looks for anything to redact. */
export const stripAnsi = (s: string): string => s.replace(ansiRe, "")

const trimChars = (s: string, chars: string, left: boolean, right: boolean): string => {
  let a = 0
  let b = s.length
  while (left && a < b && chars.includes(s[a] ?? "")) a++
  while (right && b > a && chars.includes(s[b - 1] ?? "")) b--
  return s.slice(a, b)
}

const normalize = (input: string, allowed: RegExp, max: number, fallback: string): string => {
  let s = input.replace(ansiRe, "").trim().toLowerCase()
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
  if (typeof v === "boolean") return [k, v]
  if (sensitiveKey.test(key) || contentKey.test(key)) return [k, REDACTED]
  if (typeof v === "string") return [k, boundedText(v, MAX_ATTRIBUTE_VALUE)]
  const f = toFloat(v)
  if (f !== undefined) return Number.isFinite(f) ? [k, f] : undefined
  return undefined
}

/** The route label to record. UI pages are recorded as "/app", with the page returned beside it. */
export const canonicalRoute = (path: string): { readonly route: string; readonly uiPage: string } => {
  if (API_ROUTES.includes(path) || UI_ROUTES.includes(path)) return { route: path, uiPage: "" }
  if (
    path === "/_localbase/backends" ||
    path === "/_localbase/model-backend" ||
    path === "/_localbase/model-imports" ||
    path === "/_localbase/auth-profiles"
  ) {
    // Recorded under the model-management route.
    return { route: "/_localbase/model-management", uiPage: path }
  }
  if (path.startsWith("/app/assets/")) return { route: "/app/assets/{asset}", uiPage: "" }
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
