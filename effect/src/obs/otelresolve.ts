// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The exporter configuration: the saved endpoint, headers and sample percentage, overridden by the
 * OTEL_* environment. An invalid variable is an error.
 */
import { Data, Result } from "effect"
import { parseHeaders, sanitizedEndpoint, signalEndpoint, validateEndpoint } from "./otlpconfig.ts"

/** The OTEL_* variables LocalBase reads; a service definition carries them. */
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

/** The resolved exporter configuration; "" is an endpoint that isn't set. */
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
  const issues: Array<string> = []
  for (const name of ENDPOINTS) {
    const v = env.get(name)
    const problem = v === undefined ? "" : validateEndpoint(v)
    if (problem !== "") issues.push(`${name}: ${problem}`)
  }
  for (const name of HEADERS) {
    const parsed = parseHeaders(env.get(name) ?? "")
    if (Result.isFailure(parsed)) issues.push(`${name}: ${parsed.failure.message}`)
  }
  for (const name of PROTOCOLS) {
    const v = env.get(name)
    if (v !== undefined && v !== "http/protobuf") issues.push(`${name}: must be http/protobuf`)
  }
  const sampler = env.get("OTEL_TRACES_SAMPLER")
  if (sampler !== undefined && !SAMPLERS.includes(sampler)) {
    issues.push(`OTEL_TRACES_SAMPLER: must be one of ${SAMPLERS.join(", ")}`)
  }
  let ratio = sampler === undefined ? samplePercent / 100 : 1
  const arg = env.get("OTEL_TRACES_SAMPLER_ARG")
  if (arg !== undefined) {
    ratio = Number(arg)
    if (!(ratio >= 0 && ratio <= 1)) issues.push("OTEL_TRACES_SAMPLER_ARG: must be a number from 0 to 1")
    else if (!sampler?.endsWith("traceidratio")) {
      issues.push("OTEL_TRACES_SAMPLER_ARG: is only valid with traceidratio or parentbased_traceidratio")
    }
  }
  if (issues.length > 0) return fail(issues.join("; "))
  const invalid = endpoint === "" ? "" : validateEndpoint(endpoint)
  if (invalid !== "") return fail(invalid)
  const parsedHeaders = parseHeaders(env.get("OTEL_EXPORTER_OTLP_HEADERS") ?? headers)
  if (Result.isFailure(parsedHeaders)) return fail(parsedHeaders.failure.message)
  const base = env.get("OTEL_EXPORTER_OTLP_ENDPOINT") ?? endpoint
  const signal = (variable: string, name: string) =>
    env.get(variable) ?? (base === "" ? "" : signalEndpoint(base, name))
  const tracesEndpoint = signal("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "traces")
  const logsEndpoint = signal("OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", "logs")
  const signalHeaders = (name: string) => Result.getOrElse(parseHeaders(env.get(name) ?? ""), () => ({}))
  const display = ENDPOINTS.map((name) => env.get(name)).find((v) => v !== undefined) ?? endpoint
  return Result.succeed({
    enabled: tracesEndpoint !== "" || logsEndpoint !== "",
    tracesEndpoint,
    logsEndpoint,
    headers: parsedHeaders.success,
    tracesHeaders: signalHeaders("OTEL_EXPORTER_OTLP_TRACES_HEADERS"),
    logsHeaders: signalHeaders("OTEL_EXPORTER_OTLP_LOGS_HEADERS"),
    sampleRatio: ratio,
    sampler: sampler ?? "parentbased_traceidratio",
    source: env.size > 0 ? "environment" : "persistent",
    displayEndpoint: sanitizedEndpoint(display)
  })
}
