// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The TS logEventSchema (internal/obs/schema.go): the reader keeps exactly the lines TS keeps, so
 * `logs` and diagnostics see the same events from any build.
 *
 * Values are checked as Go's json.Unmarshal reads them: a null where a string is wanted reads as "".
 */
import {
  API_ROUTES,
  CATEGORIES,
  MAX_ATTRIBUTE_VALUE,
  MAX_ATTRIBUTES,
  MAX_COMPONENT,
  MAX_EVENT_NAME,
  MAX_MESSAGE,
  MAX_REQUEST_ID,
  requestIdRe,
  RUNTIMES,
  UI_ROUTES
} from "./event.ts"

const uuidRe =
  /^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/
const isoRe =
  /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/
const componentRe = /^[a-z][a-z0-9-]*$/
const attrNameRe = /^[a-z][a-z0-9_.-]*$/
const traceIdRe = /^[0-9a-f]{32}$/
const spanIdRe = /^[0-9a-f]{16}$/
export const eventNameRe = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/
const SEVERITIES = ["debug", "info", "warn", "error"]
const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]
const GATEWAY_PATHS: ReadonlyArray<string> = [
  ...API_ROUTES,
  ...UI_ROUTES,
  ...API_ROUTES.map((r) => "/app/api" + r),
  "unmatched-route"
]

type Obj = Record<string, unknown>

const isObject = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v)

/** An object with no keys outside allowed. */
const strict = (v: unknown, ...allowed: Array<string>): Obj | undefined => {
  if (!isObject(v)) return undefined
  for (const k of Object.keys(v)) if (!allowed.includes(k)) return undefined
  return v
}

/** A string (or null, read as "") whose UTF-16 length is within bounds. */
const str = (v: unknown, lo: number, hi: number): string | undefined => {
  const s = v === null ? "" : typeof v === "string" ? v : undefined
  if (s === undefined || s.length < lo || s.length > hi) return undefined
  return s
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined)

interface Check {
  readonly key: string
  readonly lo: number
  readonly hi: number
  readonly re?: RegExp
  readonly options?: ReadonlyArray<string>
  readonly optional?: boolean
}

const CHECKS: ReadonlyArray<Check> = [
  { key: "id", lo: 1, hi: 1 << 20, re: uuidRe },
  { key: "timestamp", lo: 1, hi: 1 << 20, re: isoRe },
  { key: "severity", lo: 1, hi: 16, options: SEVERITIES },
  { key: "eventName", lo: 1, hi: MAX_EVENT_NAME, re: eventNameRe },
  { key: "category", lo: 1, hi: 16, options: CATEGORIES },
  { key: "component", lo: 1, hi: MAX_COMPONENT, re: componentRe },
  { key: "runtime", lo: 1, hi: 16, options: RUNTIMES },
  { key: "message", lo: 1, hi: MAX_MESSAGE },
  { key: "requestId", lo: 1, hi: MAX_REQUEST_ID, re: requestIdRe, optional: true }
]

/** Whether a parsed line is a valid schema-2 event. */
export const validEvent = (parsed: unknown): boolean => {
  const m = strict(
    parsed,
    "schemaVersion",
    "id",
    "timestamp",
    "severity",
    "eventName",
    "category",
    "component",
    "runtime",
    "message",
    "requestId",
    "trace",
    "http",
    "error",
    "attributes"
  )
  if (m === undefined || num(m["schemaVersion"]) !== 2) return false
  for (const c of CHECKS) {
    if (!Object.hasOwn(m, c.key)) {
      if (c.optional === true) continue
      return false
    }
    const s = str(m[c.key], c.lo, c.hi)
    if (
      s === undefined ||
      (c.re !== undefined && !c.re.test(s)) ||
      (c.options !== undefined && !c.options.includes(s))
    ) {
      return false
    }
  }
  if (Object.hasOwn(m, "trace")) {
    const t = strict(m["trace"], "traceId", "spanId")
    if (t === undefined) return false
    const trace = str(t["traceId"], 32, 32)
    const span = str(t["spanId"], 16, 16)
    if (
      trace === undefined ||
      span === undefined ||
      !traceIdRe.test(trace) ||
      !spanIdRe.test(span) ||
      trace === "0".repeat(32) ||
      span === "0".repeat(16)
    ) {
      return false
    }
  }
  if (Object.hasOwn(m, "http")) {
    const h = strict(m["http"], "method", "path", "status", "durationMs")
    if (h === undefined) return false
    const method = str(h["method"], 1, 16)
    const path = str(h["path"], 1, 1 << 10)
    const status = num(h["status"])
    const duration = num(h["durationMs"])
    if (
      method === undefined ||
      path === undefined ||
      status === undefined ||
      duration === undefined ||
      !HTTP_METHODS.includes(method) ||
      !GATEWAY_PATHS.includes(path) ||
      status !== Math.trunc(status) ||
      status < 100 ||
      status > 599 ||
      duration < 0 ||
      duration > 3_600_000
    ) {
      return false
    }
  }
  if (Object.hasOwn(m, "error")) {
    const e = strict(m["error"], "type", "message", "code")
    if (e === undefined || str(e["type"], 1, 128) === undefined || str(e["message"], 1, MAX_MESSAGE) === undefined) {
      return false
    }
    if (Object.hasOwn(e, "code") && str(e["code"], 1, 128) === undefined) return false
  }
  if (Object.hasOwn(m, "attributes")) {
    const attrs = m["attributes"]
    if (!isObject(attrs) || Object.keys(attrs).length > MAX_ATTRIBUTES) return false
    for (const [k, v] of Object.entries(attrs)) {
      if (k.length > 64 || !attrNameRe.test(k)) return false
      if (str(v, 0, MAX_ATTRIBUTE_VALUE) !== undefined || num(v) !== undefined || typeof v === "boolean") continue
      return false
    }
  }
  return true
}
