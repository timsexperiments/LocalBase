// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { ConfigProvider, Effect, Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { resolveOtelWithEnvironment } from "../../src/obs/otelresolve.ts"
import { parseHeaders, sanitizedEndpoint, signalEndpoint, validateEndpoint } from "../../src/obs/otlpconfig.ts"
import { Sampler } from "../../src/obs/sampler.ts"

interface Case {
  readonly config: { readonly otelEndpoint: string; readonly otelHeaders: string; readonly otelSampleRatio: number }
  readonly env: Record<string, string>
  readonly result?: {
    readonly enabled: boolean
    readonly tracesEndpoint: string | null
    readonly logsEndpoint: string | null
    readonly headers: Record<string, string>
    readonly tracesHeaders: Record<string, string>
    readonly logsHeaders: Record<string, string>
    readonly sampleRatio: number
    readonly sampler: string
    readonly source: string
    readonly displayEndpoint: string
  }
  readonly error?: string
}

const resolve = (config: Case["config"], env: Record<string, string>) =>
  resolveOtelWithEnvironment(config.otelEndpoint, config.otelHeaders, config.otelSampleRatio).pipe(
    Effect.result,
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
    Effect.runSync
  )

test("saved settings and OTEL_* variables resolve to the recorded configuration or error", () => {
  const cases: Array<Case> = JSON.parse(fs.readFileSync(join(import.meta.dir, "testdata/otelconfig.json"), "utf8"))
  expect(cases.length).toBeGreaterThanOrEqual(60)
  for (const c of cases) {
    const label = `${c.config.otelEndpoint} ${JSON.stringify(c.env)}`
    const got = resolve(c.config, c.env)
    if (c.error !== undefined) {
      expect({ label, error: Result.isFailure(got) ? got.failure.message : "none" }).toEqual({ label, error: c.error })
      continue
    }
    if (Result.isFailure(got)) throw new Error(`${label}: ${got.failure.message}`)
    const r = c.result
    if (r === undefined) throw new Error("a case with neither result nor error")
    expect({ label, got: got.success }).toEqual({
      label,
      got: { ...r, tracesEndpoint: r.tracesEndpoint ?? "", logsEndpoint: r.logsEndpoint ?? "" }
    })
  }
})

test("endpoints and headers are validated", () => {
  expect(validateEndpoint("not a url")).toBe("Invalid URL")
  expect(validateEndpoint("mailto:x")).toBe("Invalid URL")
  expect(validateEndpoint("http://h:x")).toBe("Invalid URL")
  expect(validateEndpoint("http://h/a b")).toBe("")
  expect(sanitizedEndpoint("HTTPS://Host.Example:443")).toBe("https://host.example/")
  expect(signalEndpoint("http://h/a%20b/", "logs")).toBe("http://h/a%20b/v1/logs")
  expect(Result.isFailure(parseHeaders("a=%zz"))).toBe(true)
  const bad = parseHeaders("bad name=1")
  expect(Result.isFailure(bad) ? bad.failure.message : "").toBe("OTLP header 1 has an invalid name.")
})

const t0 = 1_000_000
const SEC = 1000
const MIN = 60 * SEC
const HOUR = 60 * MIN

test("the sampler holds back past its limit and counts what it held", () => {
  const s = new Sampler(MIN, 3)
  for (let i = 0; i < 3; i++) expect(s.allow(t0 + i * SEC)).toBe(true)
  for (let i = 0; i < 10; i++) expect(s.allow(t0 + 10 * SEC)).toBe(false)
  expect(s.flush(t0 + 30 * SEC)).toBe(0)
  expect(s.flush(t0 + MIN)).toBe(10)
  expect(s.flush(t0 + MIN)).toBe(0)
  expect(s.allow(t0 + MIN + SEC)).toBe(true)
  // An interval that passes with nothing held back has nothing to say.
  const q = new Sampler(MIN, 3)
  q.allow(t0)
  expect(q.flush(t0 + HOUR)).toBe(0)
  // Allow alone moves to the next interval too, and carries what it held back to Flush.
  const r = new Sampler(MIN, 1)
  r.allow(t0)
  r.allow(t0)
  expect(r.allow(t0 + HOUR)).toBe(true)
  expect(r.flush(t0 + HOUR)).toBe(1)
})

// At the end, what this interval held back is said too, and only once.
test("draining reports everything held back once", () => {
  const s = new Sampler(MIN, 1)
  s.allow(t0)
  s.allow(t0) // held back in an interval that will end
  s.allow(t0 + HOUR)
  s.allow(t0 + HOUR)
  s.allow(t0 + HOUR) // two held back in the one still open
  expect(s.drain(t0 + HOUR)).toBe(3)
  expect(s.drain(t0 + HOUR)).toBe(0)
  expect(s.flush(t0 + 2 * HOUR)).toBe(0)
  // Draining doesn't give back the interval's allowance.
  const q = new Sampler(MIN, 1)
  q.allow(t0)
  expect(q.drain(t0)).toBe(0)
  expect(q.allow(t0)).toBe(false)
})

test("opaque URLs and bad userinfo are refused", () => {
  for (const raw of ["http:foo", "http://a%zz@host", "http://a:b%zz@host"]) {
    expect(validateEndpoint(raw)).toBe("Invalid URL")
    const got = resolve(
      { otelEndpoint: "", otelHeaders: "", otelSampleRatio: 100 },
      { OTEL_EXPORTER_OTLP_ENDPOINT: raw }
    )
    expect(Result.isFailure(got)).toBe(true)
  }
  expect(validateEndpoint("http://a%41@host")).toBe(
    "must not contain credentials, query parameters, or a fragment; use OTLP headers for authentication"
  )
})
