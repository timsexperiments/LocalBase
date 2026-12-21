// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/runtime fit_test.go (the fit half of TestCatalogMemoryMatchesTypeScript),
 * fit_read_test.go, observed_fit_test.go, capabilities_test.go (TestResolveCapabilitiesMatchesTypeScript
 * against testdata/capabilities.json, TestDetectCapabilitiesMatchesTypeScript with LOCALBASE_TEST_MODELS_ROOT,
 * TestAnalyzeChatTemplate).
 */
import { afterAll, expect, test } from "bun:test"
import { Effect } from "effect"
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, ftruncateSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { builtInCatalog, loadWithFormer } from "../../src/catalog/catalog.ts"
import { primary } from "../../src/catalog/spec.ts"
import { ReadError } from "../../src/store/errors.ts"
import * as Store from "../../src/store/store.ts"
import {
  analyzeChatTemplate,
  detectCapabilities,
  mismatchJson,
  resolveCapabilities
} from "../../src/runtime/capabilities.ts"
import { fitFor, modelFit, observedFit } from "../../src/runtime/fit.ts"
import { REPO } from "../fixture.ts"
import { run } from "../store/helpers.ts"

const dirs: Array<string> = []
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "lb-runtime-"))
  dirs.push(d)
  return d
}

test("TestCatalogMemoryMatchesTypeScript (fit)", async () => {
  const cases = JSON.parse(readFileSync(join(REPO, "internal/memory/testdata/catalog-memory.json"), "utf8")) as Array<{
    modelId: string
    minVramGb: number
    source: string
    launchShape: string
  }>
  const cat = Effect.runSync(loadWithFormer())
  for (const c of cases) {
    const f = fitFor(cat.byId(c.modelId)!, 64, undefined, [], [])
    expect([c.modelId, f.minVramGb, f.source, f.launchShape]).toEqual([c.modelId, c.minVramGb, c.source, c.launchShape])
  }
})

test("TestModelFitReportsAFailedPeakRead", async () => {
  const cat = builtInCatalog()
  const spec = cat.all().find((s) => (primary(s)?.sha256 ?? "") !== "")!
  const dir = tempDir()
  const st = await run(Store.open(join(dir, "local-base.db")))
  try {
    const models = join(dir, "models")
    mkdirSync(models, { recursive: true })
    for (const a of spec.artifacts) {
      const fd = openSync(join(models, a.filename), "w")
      ftruncateSync(fd, a.expectedSizeBytes)
      closeSync(fd)
    }
    expect(await run(modelFit(st, cat, spec, models, 64))).toBeDefined()
    await run(st.sql`DROP TABLE model_observed_memory`)
    const r = await run(Effect.flip(modelFit(st, cat, spec, models, 64)))
    expect(r).toBeInstanceOf(ReadError)
    expect((r as ReadError).step).toBe(`reading the memory peaks seen for ${spec.modelId}`)
  } finally {
    await run(st.close)
  }
})

test("TestObservedFit", async () => {
  const cat = builtInCatalog()
  const s = cat.all().find((x) => x.kind === "llm" && (primary(x)?.sha256 ?? "") !== "")!
  const st = await run(Store.open(join(tempDir(), "local-base.db")))
  const plain = fitFor(s, 64, undefined, [], cat.plannableFeedPeaks(s))
  let r = await run(observedFit(undefined, cat, s, 64))
  expect(r.err).toBeUndefined()
  expect(r.fit).toEqual(plain)
  r = await run(observedFit(st, cat, s, 64))
  expect(r.err).toBeUndefined()
  expect(r.fit).toEqual(plain)
  const peak = {
    modelId: s.modelId,
    artifactSha256: primary(s)!.sha256,
    launchShape: plain.launchShape,
    peakBytes: 3 * 2 ** 30,
    method: "footprint",
    observedAt: "2026-01-01T00:00:00.000Z"
  }
  await run(st.recordObservedPeak(peak))
  const seen = fitFor(s, 64, undefined, [peak], cat.plannableFeedPeaks(s))
  r = await run(observedFit(st, cat, s, 64))
  expect(r.err).toBeUndefined()
  expect([r.fit.source, r.fit.observedPeakBytes, r.fit.minVramGb]).toEqual(["observed", 3 * 2 ** 30, seen.minVramGb])
  await run(st.close)
  r = await run(observedFit(st, cat, s, 64))
  expect(r.err).toBeDefined()
  expect(r.fit.source).not.toBe("observed")
})

interface CapCase {
  readonly modelId: string
  readonly detected: {
    readonly capabilities: ReadonlyArray<[string, boolean]>
    readonly inputModalities: Array<string> | null
    readonly evidence: Array<string> | null
  } | null
  readonly runtime: { readonly capabilities: Record<string, boolean>; readonly inputModalities: Array<string> } | null
  readonly capabilities: ReadonlyArray<unknown> | null
  readonly inputModalities: { readonly values: ReadonlyArray<string>; readonly source: string }
  readonly mismatches: ReadonlyArray<unknown> | null
}

const capCases = (): ReadonlyArray<CapCase> =>
  (
    JSON.parse(readFileSync(join(REPO, "internal/runtime/testdata/capabilities.json"), "utf8")) as {
      cases: ReadonlyArray<CapCase>
    }
  ).cases

test("TestResolveCapabilitiesMatchesTypeScript", () => {
  const cases = capCases()
  const cat = Effect.runSync(loadWithFormer())
  for (const c of cases) {
    const spec = cat.byId(c.modelId)
    expect(spec).toBeDefined()
    const det =
      c.detected === null
        ? undefined
        : {
            capabilities: new Map(c.detected.capabilities),
            inputModalities: c.detected.inputModalities ?? undefined,
            evidence: c.detected.evidence ?? []
          }
    const rt =
      c.runtime === null
        ? undefined
        : {
            modelId: "",
            artifactSha256: "",
            capabilities: c.runtime.capabilities,
            inputModalities: c.runtime.inputModalities,
            buildInfo: ""
          }
    const got = resolveCapabilities(spec!, det, rt)
    expect<unknown>([c.modelId, got.capabilities]).toEqual([c.modelId, [...(c.capabilities ?? [])]])
    expect([c.modelId, got.inputModalities, got.inputSource]).toEqual([
      c.modelId,
      c.inputModalities.values,
      c.inputModalities.source
    ])
    expect<unknown>([c.modelId, got.mismatches.map(mismatchJson)]).toEqual([c.modelId, [...(c.mismatches ?? [])]])
  }
})

// TestDetectCapabilitiesMatchesTypeScript: re-reads the files the golden was built from
// (LOCALBASE_TEST_MODELS_ROOT: the models/ directory, read only). Skipped without it, as in Go.
const modelsRoot = process.env.LOCALBASE_TEST_MODELS_ROOT ?? ""
test.skipIf(modelsRoot === "")("TestDetectCapabilitiesMatchesTypeScript", async () => {
  const cat = Effect.runSync(loadWithFormer())
  for (const c of capCases()) {
    if (c.runtime !== null) continue
    const spec = cat.byId(c.modelId)!
    const got = await Effect.runPromise(detectCapabilities(spec, join(modelsRoot, spec.kind)))
    const want = c.detected
    expect([c.modelId, got === undefined]).toEqual([c.modelId, want === null])
    if (got === undefined || want === null) continue
    // The Map keeps insertion order, so the entries check both Go's Order and its Capabilities.
    expect<unknown>([c.modelId, [...got.capabilities], got.inputModalities ?? null, got.evidence]).toEqual([
      c.modelId,
      want.capabilities,
      want.inputModalities,
      want.evidence ?? []
    ])
  }
})

test("TestAnalyzeChatTemplate", () => {
  const plain = analyzeChatTemplate("{% for m in messages %}{{ m.content }}{% endfor %}")
  expect(plain.get("tool-calling") === true || plain.get("reasoning") === true).toBe(false)
  const tools = analyzeChatTemplate("{% if tools %}<think>{% endif %}")
  expect([tools.get("tool-calling"), tools.get("reasoning")]).toEqual([true, true])
})
