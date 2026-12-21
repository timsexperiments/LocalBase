// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/obs: otelresolve_test.go, sampler_test.go
import { expect, test } from "bun:test"
import { Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { jsNumber, resolveOtel } from "../../src/obs/otelresolve.ts"
import { parseHeaders, sanitizedEndpoint, signalEndpoint, validateEndpoint } from "../../src/obs/otlpconfig.ts"
import { Sampler } from "../../src/obs/sampler.ts"
import { REPO } from "../fixture.ts"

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

// TestResolveOtelGolden replays tools/golden/otelconfig.ts: saved settings under OTEL_* environments
// resolve to the TS configuration, or fail with the message the TS CLI prints.
test("TestResolveOtelGolden", () => {
  const cases: Array<Case> = JSON.parse(fs.readFileSync(join(REPO, "internal/obs/testdata/otelconfig.json"), "utf8"))
  expect(cases.length).toBeGreaterThanOrEqual(60)
  for (const c of cases) {
    const label = `${c.config.otelEndpoint} ${JSON.stringify(c.env)}`
    const got = resolveOtel(c.config.otelEndpoint, c.config.otelHeaders, c.config.otelSampleRatio, (k) => c.env[k])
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

test("endpoints and headers as Go reads them", () => {
  expect(validateEndpoint("not a url")).toBe("Invalid URL")
  expect(validateEndpoint("mailto:x")).toBe("Invalid URL")
  expect(validateEndpoint("http://h:x")).toBe("Invalid URL")
  expect(validateEndpoint("http://h/a b")).toBe("")
  expect(sanitizedEndpoint("HTTPS://Host.Example:443")).toBe("https://host.example/")
  expect(signalEndpoint("http://h/a%20b/", "logs")).toBe("http://h/a%20b/v1/logs")
  expect(Result.isFailure(parseHeaders("a=%zz"))).toBe(true)
  const bad = parseHeaders("bad name=1")
  expect(Result.isFailure(bad) ? bad.failure.message : "").toBe('OTLP header name "bad name" is invalid.')
  expect(jsNumber(" 0.5 ")).toBe(0.5)
  expect(jsNumber("0x10")).toBe(16)
  expect(jsNumber("0x1p3")).toBe(8)
  expect(jsNumber("0b1")).toBeNaN()
  expect(jsNumber("1e400")).toBeNaN()
  expect(jsNumber("-Infinity")).toBe(-Infinity)
})

const t0 = 1_000_000
const SEC = 1000
const MIN = 60 * SEC
const HOUR = 60 * MIN

test("TestSampler", () => {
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
test("TestDrainSaysEverythingHeldBackOnce", () => {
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

test("review: opaque endpoints and userinfo escapes as Go's net/url treats them", () => {
  // An opaque URL is written as its opaque part: Go's URL.String ignores the new path.
  expect(signalEndpoint("http:foo", "traces")).toBe("http:foo")
  const opaque = resolveOtel("", "", 100, (k) => (k === "OTEL_EXPORTER_OTLP_ENDPOINT" ? "http:foo" : undefined))
  if (Result.isFailure(opaque)) throw new Error(opaque.failure.message)
  expect(opaque.success.tracesEndpoint).toBe("http:foo")
  expect(opaque.success.logsEndpoint).toBe("http:foo")
  // Go unescapes userinfo, so a bad escape there is no URL at all.
  for (const raw of ["http://a%zz@host", "http://a:b%zz@host"]) {
    expect(validateEndpoint(raw)).toBe("Invalid URL")
    const got = resolveOtel("", "", 100, (k) => (k === "OTEL_EXPORTER_OTLP_ENDPOINT" ? raw : undefined))
    expect(Result.isFailure(got) ? got.failure.message : "none").toBe("Invalid URL")
  }
  expect(validateEndpoint("http://a%41@host")).toBe(
    "must not contain credentials, query parameters, or a fragment; use OTLP headers for authentication"
  )
})
