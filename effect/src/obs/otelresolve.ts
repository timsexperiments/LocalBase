// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The exporter configuration (internal/obs/otelresolve.go, TS resolveOtelConfiguration): the saved
 * endpoint, headers and sample percentage, overridden by the OTEL_* environment. An invalid variable
 * is an error, with the message the TS CLI prints.
 */
import { Data, Result } from "effect"
import { byteLength } from "./event.ts"
import { parse } from "./url.ts"
import {
  CREDENTIALS_PROBLEM,
  trimWhitespace,
  parseHeaders,
  sanitizedEndpoint,
  signalEndpoint,
  validateEndpoint
} from "./otlpconfig.ts"

/** The OTEL_* variables LocalBase reads (TS OTEL_ENVIRONMENT_NAMES); a service definition carries them. */
export const OTEL_ENVIRONMENT_NAMES: ReadonlyArray<string> = [
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
  "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
  "OTEL_EXPORTER_OTLP_LOGS_HEADERS",
  "OTEL_EXPORTER_OTLP_PROTOCOL",
  "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
  "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL",
  "OTEL_TRACES_SAMPLER",
  "OTEL_TRACES_SAMPLER_ARG"
]

const SAMPLERS = [
  "always_on",
  "always_off",
  "traceidratio",
  "parentbased_always_on",
  "parentbased_always_off",
  "parentbased_traceidratio"
]

const ENDPOINTS = [
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
  "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"
]
const HEADERS = ["OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_TRACES_HEADERS", "OTEL_EXPORTER_OTLP_LOGS_HEADERS"]
const PROTOCOLS = [
  "OTEL_EXPORTER_OTLP_PROTOCOL",
  "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
  "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL"
]

/** The resolved exporter configuration (TS OtelConfiguration); "" is an endpoint that isn't set. */
export interface OtelConfig {
  readonly enabled: boolean
  readonly tracesEndpoint: string
  readonly logsEndpoint: string
  readonly headers: Readonly<Record<string, string>>
  readonly tracesHeaders: Readonly<Record<string, string>>
  readonly logsHeaders: Readonly<Record<string, string>>
  readonly sampleRatio: number
  readonly sampler: string
  /** "environment" or "persistent". */
  readonly source: string
  readonly displayEndpoint: string
}

export class OtelConfigError extends Data.TaggedError("OtelConfigError")<{ readonly message: string }> {}

/** Validates an OTLP endpoint as otelEndpointSchema does; undefined is TS's new URL() throwing. */
const endpointIssues = (v: string): Array<string> | undefined => {
  const u = parse(v)
  if (u === undefined || u.scheme === "" || (u.host === "" && u.opaque === "")) return undefined
  const issues: Array<string> = []
  if (byteLength(v) > 2048) issues.push("Too big: expected string to have <=2048 characters")
  if (u.scheme !== "http" && u.scheme !== "https") issues.push("must use http or https")
  if (u.hasUser || u.rawQuery !== "" || u.fragment !== "" || v.includes("?") || v.includes("#")) {
    issues.push(CREDENTIALS_PROBLEM)
  }
  return issues
}

const MAX_INT64 = 2n ** 63n - 1n

/**
 * JavaScript's Number(string) for the decimal forms an environment variable holds, as the Go build
 * reads it: anything else (and a decimal out of float64's range) is NaN.
 */
export const jsNumber = (s: string): number => {
  const t = trimWhitespace(s)
  if (t === "") return 0
  if (t === "Infinity" || t === "+Infinity") return Infinity
  if (t === "-Infinity") return -Infinity
  if (/[_xXoObBpPnN]/.test(t) && !t.toLowerCase().startsWith("0x")) return NaN
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(t)) {
    const f = Number(t)
    return Number.isFinite(f) ? f : NaN // strconv.ParseFloat's range error
  }
  const hexFloat = /^0[xX]([0-9a-fA-F]*)(?:\.([0-9a-fA-F]*))?[pP]([+-]?\d+)$/.exec(t)
  if (hexFloat !== null && ((hexFloat[1] ?? "") + (hexFloat[2] ?? "")).length > 0) {
    const frac = hexFloat[2] ?? ""
    const mantissa = parseInt((hexFloat[1] ?? "") + frac || "0", 16)
    const f = mantissa * Math.pow(2, Number(hexFloat[3]) - 4 * frac.length)
    return Number.isFinite(f) ? f : NaN
  }
  if (/^0[xX][0-9a-fA-F]+$/.test(t)) {
    const n = BigInt(t)
    return n > MAX_INT64 ? NaN : Number(n)
  }
  return NaN
}

/** Resolves the saved settings against the OTEL_* environment. */
export const resolveOtel = (
  endpoint: string,
  headers: string,
  samplePercent: number,
  getenv: (name: string) => string | undefined
): Result.Result<OtelConfig, OtelConfigError> => {
  const env = new Map<string, string>()
  for (const name of OTEL_ENVIRONMENT_NAMES) {
    const v = getenv(name)
    if (v !== undefined && v !== "") env.set(name, v)
  }
  const fail = (message: string) => Result.fail(new OtelConfigError({ message }))
  // The TS otelEnvironmentSchema, issue for issue in schema order; a value that is not a URL at all
  // throws "Invalid URL" outright, as there.
  const issues: Array<string> = []
  for (const name of ENDPOINTS) {
    const v = env.get(name)
    if (v === undefined) continue
    const list = endpointIssues(v)
    if (list === undefined) return fail("Invalid URL")
    for (const msg of list) issues.push(`${name}: ${msg}`)
  }
  for (const name of HEADERS) {
    const v = env.get(name)
    if (v === undefined) continue
    if (byteLength(v) > 8192) {
      issues.push(`${name}: Too big: expected string to have <=8192 characters`)
      continue
    }
    const parsed = parseHeaders(v)
    if (Result.isFailure(parsed)) issues.push(`${name}: ${parsed.failure.message}`)
  }
  for (const name of PROTOCOLS) {
    const v = env.get(name)
    if (v !== undefined && v !== "http/protobuf") issues.push(`${name}: Invalid input: expected "http/protobuf"`)
  }
  let sampler = env.get("OTEL_TRACES_SAMPLER")
  const hasSampler = sampler !== undefined
  if (sampler !== undefined && !SAMPLERS.includes(sampler)) {
    issues.push(`OTEL_TRACES_SAMPLER: Invalid option: expected one of "${SAMPLERS.join('"|"')}"`)
  }
  let ratio = samplePercent / 100
  const arg = env.get("OTEL_TRACES_SAMPLER_ARG")
  if (arg !== undefined) {
    const f = jsNumber(arg)
    if (Number.isNaN(f)) issues.push("OTEL_TRACES_SAMPLER_ARG: Invalid input: expected number, received NaN")
    else if (!Number.isFinite(f))
      issues.push("OTEL_TRACES_SAMPLER_ARG: Invalid input: expected number, received number")
    else if (f < 0) issues.push("OTEL_TRACES_SAMPLER_ARG: Too small: expected number to be >=0")
    else if (f > 1) issues.push("OTEL_TRACES_SAMPLER_ARG: Too big: expected number to be <=1")
    ratio = f
  } else if (hasSampler) {
    ratio = 1
  }
  if (
    issues.length === 0 &&
    arg !== undefined &&
    sampler !== "traceidratio" &&
    sampler !== "parentbased_traceidratio"
  ) {
    issues.push("OTEL_TRACES_SAMPLER_ARG: is only valid with traceidratio or parentbased_traceidratio")
  }
  if (issues.length > 0) return fail(issues.join("; "))
  sampler ??= "parentbased_traceidratio"
  if (endpoint !== "") {
    const msg = validateEndpoint(endpoint)
    if (msg !== "") return fail(msg)
  }
  const base = env.get("OTEL_EXPORTER_OTLP_ENDPOINT") ?? endpoint
  let tracesEndpoint = env.get("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT") ?? ""
  let logsEndpoint = env.get("OTEL_EXPORTER_OTLP_LOGS_ENDPOINT") ?? ""
  if (tracesEndpoint === "" && base !== "") tracesEndpoint = signalEndpoint(base, "traces")
  if (logsEndpoint === "" && base !== "") logsEndpoint = signalEndpoint(base, "logs")
  const headerText = env.has("OTEL_EXPORTER_OTLP_HEADERS") ? (env.get("OTEL_EXPORTER_OTLP_HEADERS") ?? "") : headers
  const parsedHeaders = parseHeaders(headerText)
  if (Result.isFailure(parsedHeaders)) return fail(parsedHeaders.failure.message)
  const orEmpty = (name: string) => Result.getOrElse(parseHeaders(env.get(name) ?? ""), () => ({}))
  let display = endpoint
  for (const name of ENDPOINTS) {
    const v = env.get(name)
    if (v !== undefined) {
      display = v
      break
    }
  }
  return Result.succeed({
    enabled: tracesEndpoint !== "" || logsEndpoint !== "",
    tracesEndpoint,
    logsEndpoint,
    headers: parsedHeaders.success,
    tracesHeaders: orEmpty("OTEL_EXPORTER_OTLP_TRACES_HEADERS"),
    logsHeaders: orEmpty("OTEL_EXPORTER_OTLP_LOGS_HEADERS"),
    sampleRatio: ratio,
    sampler,
    source: env.size > 0 ? "environment" : "persistent",
    displayEndpoint: sanitizedEndpoint(display)
  })
}
