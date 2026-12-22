// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The exporter configuration: the saved endpoint, headers and sample percentage, overridden by the
 * OTEL_* environment. An invalid variable is an error.
 */
import { Data, Effect, Redacted, Result } from "effect"
import { environment, readVariables } from "../conf/environment.ts"
import { parseHeaders, sanitizedEndpoint, signalEndpoint, validateEndpoint } from "./otlpconfig.ts"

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

/** The OTEL_* variables; every invalid one is named in the failure. */
export const readOtelEnvironment = readVariables({
  endpoint: environment.otelEndpoint,
  tracesEndpoint: environment.otelTracesEndpoint,
  logsEndpoint: environment.otelLogsEndpoint,
  headers: environment.otelHeaders,
  tracesHeaders: environment.otelTracesHeaders,
  logsHeaders: environment.otelLogsHeaders,
  protocol: environment.otelProtocol,
  tracesProtocol: environment.otelTracesProtocol,
  logsProtocol: environment.otelLogsProtocol,
  sampler: environment.otelTracesSampler,
  samplerArg: environment.otelTracesSamplerArg
}).pipe(Effect.mapError((e) => new OtelConfigError({ message: e.message })))

export type OtelEnvironment = Effect.Success<typeof readOtelEnvironment>

const headersOf = (raw: Redacted.Redacted<string> | undefined, saved = "") =>
  Result.mapError(
    parseHeaders(raw === undefined ? saved : Redacted.value(raw)),
    (e) => new OtelConfigError({ message: e.message })
  )

/** Resolves the saved settings against the environment, which wins. */
export const resolveOtel = (
  endpoint: string,
  headers: string,
  samplePercent: number,
  env: Partial<OtelEnvironment> = {}
): Result.Result<OtelConfig, OtelConfigError> =>
  Result.gen(function* () {
    const fail = (message: string) => Result.fail(new OtelConfigError({ message }))
    const { sampler = "", samplerArg } = env
    if (samplerArg !== undefined && !sampler.endsWith("traceidratio")) {
      return yield* fail(
        `${environment.otelTracesSamplerArg.name}: is only valid with traceidratio or parentbased_traceidratio`
      )
    }
    const invalid = endpoint === "" ? "" : validateEndpoint(endpoint)
    if (invalid !== "") return yield* fail(invalid)
    const base = env.endpoint || endpoint
    const tracesEndpoint = env.tracesEndpoint || (base === "" ? "" : signalEndpoint(base, "traces"))
    const logsEndpoint = env.logsEndpoint || (base === "" ? "" : signalEndpoint(base, "logs"))
    return {
      enabled: tracesEndpoint !== "" || logsEndpoint !== "",
      tracesEndpoint,
      logsEndpoint,
      headers: yield* headersOf(env.headers, headers),
      tracesHeaders: yield* headersOf(env.tracesHeaders),
      logsHeaders: yield* headersOf(env.logsHeaders),
      sampleRatio: samplerArg ?? (sampler === "" ? samplePercent / 100 : 1),
      sampler: sampler || "parentbased_traceidratio",
      source: Object.values(env).some((v) => v !== undefined && v !== "") ? "environment" : "persistent",
      displayEndpoint: sanitizedEndpoint(env.endpoint || env.tracesEndpoint || env.logsEndpoint || endpoint)
    }
  })

export const resolveOtelWithEnvironment = (endpoint: string, headers: string, samplePercent: number) =>
  Effect.flatMap(readOtelEnvironment, (env) => Effect.fromResult(resolveOtel(endpoint, headers, samplePercent, env)))
