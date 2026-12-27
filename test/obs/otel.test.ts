// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Where telemetry goes: the saved settings with OTEL_* variables over them, and the rate at which a log repeats. */
import { describe, expect, test } from "bun:test"
import { ConfigProvider, Effect, Result } from "effect"
import { type OtelConfig, resolveOtelWithEnvironment } from "../../src/obs/otelresolve.ts"
import { CREDENTIALS_PROBLEM, sanitizedEndpoint, signalEndpoint, validateEndpoint } from "../../src/obs/otlpconfig.ts"
import { Sampler } from "../../src/obs/sampler.ts"

const [ENDPOINT, HEADERS] = ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS"]
const [SAMPLER, SAMPLER_ARG] = ["OTEL_TRACES_SAMPLER", "OTEL_TRACES_SAMPLER_ARG"]

const resolve = (saved: { endpoint?: string; headers?: string; percent?: number }, env: Record<string, string>) =>
  resolveOtelWithEnvironment(saved.endpoint ?? "", saved.headers ?? "", saved.percent ?? 100).pipe(
    Effect.result,
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
    Effect.runSync
  )

const resolved = (...args: Parameters<typeof resolve>): OtelConfig => {
  const r = resolve(...args)
  if (Result.isFailure(r)) throw r.failure
  return r.success
}

describe("the export settings", () => {
  const OFF: OtelConfig = {
    enabled: false,
    tracesEndpoint: "",
    logsEndpoint: "",
    headers: {},
    tracesHeaders: {},
    logsHeaders: {},
    sampleRatio: 1,
    sampler: "parentbased_traceidratio",
    source: "persistent",
    displayEndpoint: ""
  }
  const SAVED = { endpoint: "http://collector:4318", headers: "a=1,B=two%20words", percent: 25 }
  const ON: OtelConfig = {
    ...OFF,
    enabled: true,
    tracesEndpoint: "http://collector:4318/v1/traces",
    logsEndpoint: "http://collector:4318/v1/logs",
    headers: { a: "1", b: "two words" },
    sampleRatio: 0.25,
    displayEndpoint: "http://collector:4318/"
  }
  const TRACES = "https://traces.example/v1/traces"
  const LOGS = "https://logs.example:8443/custom"

  test("are off when nothing is set", () => {
    expect(resolved({}, {})).toEqual(OFF)
    expect(resolved({}, { [ENDPOINT]: "" })).toEqual(OFF)
  })

  test.each<[Record<string, string>, Partial<OtelConfig>]>([
    [{}, { source: "persistent" }],
    [{ [ENDPOINT]: "" }, { source: "persistent" }],
    [
      { [ENDPOINT]: "http://env.example:80/prefix//" },
      {
        tracesEndpoint: "http://env.example/prefix/v1/traces",
        logsEndpoint: "http://env.example/prefix/v1/logs",
        displayEndpoint: "http://env.example/prefix//"
      }
    ],
    [{ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: TRACES }, { tracesEndpoint: TRACES, displayEndpoint: TRACES }],
    [{ OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: LOGS }, { logsEndpoint: LOGS, displayEndpoint: LOGS }],
    [{ [HEADERS]: "authorization=Bearer%20x" }, { headers: { authorization: "Bearer x" } }],
    [
      { OTEL_EXPORTER_OTLP_TRACES_HEADERS: "x-a=1", OTEL_EXPORTER_OTLP_LOGS_HEADERS: "x-b=2" },
      { tracesHeaders: { "x-a": "1" }, logsHeaders: { "x-b": "2" } }
    ],
    [{ [SAMPLER]: "always_on" }, { sampler: "always_on", sampleRatio: 1 }],
    [
      { [SAMPLER]: "traceidratio", [SAMPLER_ARG]: "0.1" },
      { sampler: "traceidratio", sampleRatio: 0.1 }
    ]
  ])("saved are replaced only by what is set: %p", (env, want) => {
    expect(resolved(SAVED, env)).toEqual({ ...ON, source: "environment", ...want })
  })

  test("can send one signal alone", () => {
    expect(resolved({}, { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: TRACES })).toMatchObject({
      enabled: true,
      tracesEndpoint: TRACES,
      logsEndpoint: ""
    })
  })

  test.each([
    [{ [SAMPLER_ARG]: "0.3" }, `${SAMPLER_ARG}: is only valid with traceidratio or parentbased_traceidratio`],
    ...["2", "-0.5", " ", "abc"].map(
      (arg) =>
        [{ [SAMPLER]: "traceidratio", [SAMPLER_ARG]: arg }, `${SAMPLER_ARG}: must be a number from 0 to 1`] as const
    ),
    [
      { [SAMPLER]: "bogus", [SAMPLER_ARG]: "0.5" },
      `${SAMPLER}: must be one of always_on, always_off, traceidratio, parentbased_always_on, parentbased_always_off, parentbased_traceidratio`
    ],
    [{ [HEADERS]: "content-type=x" }, `${HEADERS}: OTLP header content-type is managed by the transport.`],
    [{ [HEADERS]: "a=1,A=2" }, `${HEADERS}: OTLP header 2 repeats an earlier name.`],
    [
      { [ENDPOINT]: "not a url", [HEADERS]: "novalue" },
      `${ENDPOINT}: Invalid URL; ${HEADERS}: OTLP headers must use key=value.`
    ],
    [
      { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "ftp://t", OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/json" },
      "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: must use http or https; OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: must be http/protobuf"
    ]
  ] as Array<[Record<string, string>, string]>)("are refused for %p, naming each variable", (env, says) => {
    const r = resolve(SAVED, env)
    expect(Result.isFailure(r) ? r.failure.message : "accepted").toBe(says)
  })
})

describe("an endpoint", () => {
  test.each([
    ["http://h/a b", ""],
    ["ftp://x", "must use http or https"],
    ...["not a url", "mailto:x", "http://h:x", "http:foo", "http://a%zz@host", "http://a:b%zz@host"].map(
      (raw) => [raw, "Invalid URL"] as const
    ),
    ...["http://u:p@x", "http://a%41@host", "http://x/?q=1", "http://x/#f"].map(
      (raw) => [raw, CREDENTIALS_PROBLEM] as const
    )
  ])("%p: %p", (raw, problem) => {
    expect(validateEndpoint(raw)).toBe(problem)
  })

  test("is shown in lower case without its scheme's port, and keeps its path's escapes", () => {
    expect(sanitizedEndpoint("HTTPS://Host.Example:443")).toBe("https://host.example/")
    expect(signalEndpoint("http://h/a%20b/", "logs")).toBe("http://h/a%20b/v1/logs")
  })
})

describe("the sampler", () => {
  const T0 = 1_000_000
  const MINUTE = 60_000
  const HOUR = 60 * MINUTE

  test("holds back past its limit, and reports what it held once the interval ends", () => {
    const s = new Sampler(MINUTE, 3)
    expect(Array.from({ length: 5 }, () => s.allow(T0))).toEqual([true, true, true, false, false])
    expect([s.flush(T0 + MINUTE / 2), s.flush(T0 + MINUTE), s.flush(T0 + MINUTE)]).toEqual([0, 2, 0])
    expect(s.allow(T0 + MINUTE + 1)).toBe(true)
    expect(s.flush(T0 + HOUR)).toBe(0)
  })

  test("reports everything held back when drained, once, and gives no allowance back", () => {
    const s = new Sampler(MINUTE, 1)
    for (const at of [T0, T0, T0 + HOUR, T0 + HOUR, T0 + HOUR]) s.allow(at)
    expect([s.drain(T0 + HOUR), s.drain(T0 + HOUR), s.flush(T0 + 2 * HOUR)]).toEqual([3, 0, 0])
    const used = new Sampler(MINUTE, 1)
    used.allow(T0)
    expect([used.drain(T0), used.allow(T0)]).toEqual([0, false])
  })
})
