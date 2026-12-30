// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Models as people see them: recommended, projected onto this computer, searched and described. */
import { loadable } from "../../src/memory/machine.ts"
import { mac } from "../memory/memorytest.ts"
import { expect, test } from "bun:test"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { IMAGE_SIZES } from "../../src/catalog/imageSizes.ts"
import type { Spec } from "../../src/catalog/spec.ts"
import {
  describeFit,
  describeLaunchShape,
  describeMismatch,
  detailLines,
  formatFileSize,
  formatGiB,
  thousands
} from "../../src/meta/labels.ts"
import { type Model, project, query, recommend, tier } from "../../src/meta/meta.ts"
import { fitFor } from "../../src/runtime/fit.ts"
import { emptyConfig } from "../../src/store/config.ts"
import { READ_PEAKS } from "../../src/store/errors.ts"
import { openStore, run } from "../effects.ts"
import { tempDir } from "../tempDirs.ts"

const catalog = builtInCatalog()

test("a model's tier is the catalog's own, or follows from its trust", () => {
  const tiers = [
    ["remote", "qualified"],
    ["", "qualified"],
    ["", "community"],
    ["", ""]
  ].map(([own, trust]) => tier({ tier: own!, trust: trust! }))
  expect(tiers).toEqual(["remote", "built-in", "user", "user"])
})

test.each(["llm", "stt", "tts", "image"])("at most six %s models are recommended, all fitting, best first", (kind) => {
  const fit = (s: Spec, gib: number) => fitFor(s, mac(gib), undefined, [], catalog.plannableFeedPeaks(s))
  const minimum = (s: Spec) => fit(s, 0).minVramGb
  for (const gib of [8, 16, 24, 1000]) {
    const picks = recommend(catalog, catalog.all(), kind, mac(gib))
    expect(picks.length).toBeLessThanOrEqual(6)
    expect(picks.every((s) => s.kind === kind && loadable(fit(s, gib).fit))).toBe(true)
    const order = picks.map((s) => (kind === "llm" ? -minimum(s) : s.storageGb))
    expect(order).toEqual(order.toSorted((a, b) => a - b))
    if (kind === "llm") expect(picks.some((s) => s.llmRuntime !== undefined)).toBe(false)
  }
  const offered = catalog.all().filter((s) => s.kind === kind && s.llmRuntime === undefined)
  expect(recommend(catalog, catalog.all(), kind, mac(1000))).toHaveLength(Math.min(offered.length, 6))
})

test("a model is projected onto this computer, and a failed read of its measurements is told", async () => {
  const store = await openStore()
  const input = {
    store,
    rootDir: tempDir(),
    catalog,
    memory: mac(64),
    cli: true,
    config: emptyConfig()
  }
  const spec = catalog.all().find((s) => s.kind === "llm" && s.trust === "qualified")!
  const before = await run(project(input, spec))
  expect(before.problems).toEqual([])
  expect(before.model.catalog.memory.fit.verdict).not.toBe("unknown")
  const lines = detailLines(before.model, false, true, false, "")
  expect(lines[0]).toBe(before.model.catalog.displayName)
  expect(lines).toContain(`  ID:             ${spec.modelId}`)
  expect(lines).toContain("  Status:         Not installed · Enabled")
  const { catalog: shown } = before.model
  const seen = { ...before.model, catalog: { ...shown, memory: { ...shown.memory, source: "observed" } } }
  expect(detailLines(seen, true, true, false, "").join()).toContain(`models forget-peaks ${spec.modelId}`)
  expect(lines.join()).not.toContain("forget-peaks")

  await run(store.sql`DROP TABLE model_observed_memory`)
  const after = await run(project(input, spec))
  expect(after.problems[0]?.kind).toBe(READ_PEAKS)
  expect(after.model.catalog.memory).toMatchObject({
    ...{ fit: { verdict: "unknown" }, demandBytes: 0, source: "unavailable", storageEstimateGb: spec.storageGb }
  })
})

test.each([
  ["dreamshaper-8-lcm", ["256x256", "512x512", "512x768", "768x512"]],
  ["juggernaut-xl-v9", IMAGE_SIZES]
])("%s lists the sizes it makes", async (id, sizes) => {
  const input = {
    rootDir: tempDir(),
    catalog,
    memory: mac(64),
    cli: true,
    config: emptyConfig()
  }
  const { model } = await run(project({ ...input, store: await openStore() }, catalog.byId(id)!))
  expect(model.catalog.capabilities).toMatchObject({ kind: "image", sizes })
})

interface Listed {
  readonly kind?: string
  readonly storage: number
  readonly minimum: number
  readonly verdict: string
  readonly context?: number
}
/** A model with only what a query reads. */
const listed = (id: string, { kind = "llm", storage, minimum, verdict, context }: Listed) =>
  ({
    id,
    catalog: {
      ...{ name: id, displayName: id.toUpperCase(), kind, quantization: "Q4", summary: "", commercialStatus: "open" },
      contextWindowTokens: context ?? null,
      memory: { storageEstimateGb: storage, minimumVramEstimateGb: minimum, fit: { verdict } },
      capabilityResolution: { capabilities: [{ id: "text-generation", source: "declared" }], mismatches: [] }
    },
    device: { selected: false, installed: id === "b", runtime: null }
  }) as unknown as Model

test.each([
  ["", "abcd"],
  ["reverse=true", "dcba"],
  ["kind=stt,bogus", "b"],
  ["installed=false", "acd"],
  ["fit=fits&fit=tight", "ab"],
  ["capability=tool-calling", ""],
  ["q=+C+", "c"],
  ["sort=size", "bcda"],
  ["sort=memory&reverse=true", "cabd"],
  ["sort=fit", "bacd"],
  ["sort=context", "cdab"],
  ["sort=context&reverse=true", "adcb"],
  ["sort=bogus", "abcd"]
])("the query %p finds %p", (text, ids) => {
  const models = [
    listed("a", { storage: 3, minimum: 9, verdict: "tight", context: 4096 }),
    listed("b", { storage: 1, minimum: 2, verdict: "fits", kind: "stt" }),
    listed("c", { storage: 2, minimum: 30, verdict: "wont-fit", context: 32768 }),
    listed("d", { storage: 2, minimum: 1, verdict: "unknown", context: 8192 })
  ]
  const found = query(models, new URLSearchParams(text))
  expect(found.map((m) => m.id).join("")).toBe(ids)
})

test("sizes, counts and fits in words", () => {
  expect(formatGiB(1.25 * 2 ** 30)).toBe("1.2 GiB")
  expect([null, 10, 1536, 5e6, 3e9].map(formatFileSize)).toEqual([
    ...["Unknown size", "1 KB", "2 KB", "5.0 MB", "3.0 GB"]
  ])
  expect([1234567, -1000].map(thousands)).toEqual(["1,234,567", "-1,000"])
  expect(describeFit("tight", 6.6, 16)).toBe("Tight fit, needs 6.6 of 16 GiB free")
  expect(describeFit("wont-fit", 14, 16)).toBe("Never loads here")
  expect(describeFit("unlikely", 14, 16, true)).toBe("Unlikely to load, needs more than this graphics card's memory")
})

test.each([
  ["backend=whisper.cpp-metal", "the whisper.cpp-metal backend"],
  ["default", "standard settings"],
  ["ctx=32768;slots=1;kv=q8_0/q8_0", "32,768-token context, 1 request at a time, q8_0 cache"],
  ["ctx=8192;slots=4;kv=f16/q8_0", "8,192-token context, 4 requests at a time, f16/q8_0 cache"],
  ["ctx=x;slots=1;kv=f16", "ctx=x;slots=1;kv=f16"]
])("the launch shape %s in words", (shape, words) => {
  expect(describeLaunchShape(shape)).toBe(words)
})

test.each<[Parameters<typeof describeMismatch>[0], string]>([
  [
    { id: "tool-calling", declared: true, detected: false, effective: false },
    "Tool calling: the catalog lists it, but the installed files don't support it. Treated as unavailable, going by the installed files."
  ],
  [
    { id: "reasoning", declared: false, detected: true, runtime: true, effective: true },
    "Reasoning: the catalog doesn't list it, the installed files support it, and the running engine reports it. Treated as available, going by the running engine."
  ],
  [
    { id: "tool-calling", declared: true, detected: true, effective: false, unsupportedReason: "It loops" },
    "Tool calling: verified unsupported. It loops. This holds even though the installed files claim it. Treated as unavailable until a runtime round-trip proves otherwise."
  ]
])("a capability the sources disagree on, in words: %#", (mismatch, words) => {
  expect(describeMismatch(mismatch)).toBe(words)
})
