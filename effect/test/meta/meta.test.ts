// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/meta: labels_backend_test.go, project_read_test.go, recommend_test.go and tier_test.go,
 * plus the query, the wording and the JSON shape of a projection.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { primary, type Spec } from "../../src/catalog/spec.ts"
import {
  describeFit,
  describeLaunchShape,
  describeMismatch,
  detailLines,
  formatFileSize,
  formatGB,
  thousands
} from "../../src/meta/labels.ts"
import { type Model, modelJson, project, query, recommend, tier } from "../../src/meta/meta.ts"
import { fitFor } from "../../src/runtime/fit.ts"
import { emptyConfig } from "../../src/store/config.ts"
import { READ_PEAKS } from "../../src/store/errors.ts"
import { open } from "../../src/store/handle.ts"

const tempDir = () => fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-meta-")))

describe("meta", () => {
  test("TestDescribeLaunchShapeNamesABackend", () => {
    expect(describeLaunchShape("backend=whisper.cpp-metal")).toBe("the whisper.cpp-metal backend")
    expect(describeLaunchShape("default")).toBe("standard settings")
    expect(describeLaunchShape("ctx=32768;slots=1;kv=q8_0/q8_0")).toBe(
      "32,768-token context, 1 request at a time, q8_0 cache"
    )
    expect(describeLaunchShape("ctx=8192;slots=4;kv=f16/q8_0")).toBe(
      "8,192-token context, 4 requests at a time, f16/q8_0 cache"
    )
    expect(describeLaunchShape("ctx=x;slots=1;kv=f16")).toBe("ctx=x;slots=1;kv=f16")
  })

  // A tier the catalog recorded wins; else a qualified entry is built-in and anything else is the user's.
  test("TestTier", () => {
    expect(tier({ tier: "remote", trust: "qualified" })).toBe("remote")
    expect(tier({ tier: "", trust: "qualified" })).toBe("built-in")
    expect(tier({ tier: "", trust: "community" })).toBe("user")
    expect(tier({ tier: "", trust: "" })).toBe("user")
  })

  // Only the kind asked for and only what fits; LLMs largest minimum first, without their own runtime;
  // the rest smallest on disk first; never more than six; no video.
  test("TestRecommend", () => {
    const cat = builtInCatalog()
    const minGb = (s: Spec) => fitFor(s, 0, undefined, [], cat.plannableFeedPeaks(s)).minVramGb
    for (const kind of ["llm", "stt", "tts", "image"]) {
      for (const vram of [4, 8, 24, 1000]) {
        const picks = recommend(cat, kind, vram)
        expect(picks.length).toBeLessThanOrEqual(6)
        picks.forEach((s, i) => {
          expect(s.kind).toBe(kind)
          expect(minGb(s)).toBeLessThanOrEqual(vram)
          if (kind === "llm") expect(s.llmRuntime).toBeUndefined()
          const prev = picks[i - 1]
          if (prev === undefined) return
          if (kind === "llm") expect(minGb(prev)).toBeGreaterThanOrEqual(minGb(s))
          else expect(prev.storageGb).toBeLessThanOrEqual(s.storageGb)
        })
      }
    }
    expect(recommend(cat, "video", 1000)).toEqual([])
    const images = cat.all().filter((s) => s.kind === "image").length
    expect(recommend(cat, "image", 1000).length).toBe(Math.min(images, 6))
  })

  test("TestProjectReportsAFailedPeakRead", async () => {
    const cat = builtInCatalog()
    const spec = cat.all().find((s) => (primary(s)?.sha256 ?? "") !== "")
    if (spec === undefined) throw new Error("no spec with a checksum")
    const dir = tempDir()
    await Effect.runPromise(
      Effect.gen(function* () {
        const st = yield* open(join(dir, "local-base.db"))
        const input = { store: st, rootDir: dir, catalog: cat, memoryGb: 64, cli: true, config: emptyConfig() }
        const before = yield* project(input, spec)
        expect(before.problems).toEqual([])
        expect(before.model.catalog.memory.fit.verdict).not.toBe("unknown")
        yield* st.sql`DROP TABLE model_observed_memory`
        const { model, problems } = yield* project(input, spec)
        expect(problems.length).toBeGreaterThan(0)
        expect(problems[0]?.kind).toBe(READ_PEAKS)
        const mem = model.catalog.memory
        expect([mem.fit.verdict, mem.demandBytes, mem.source, mem.storageEstimateGb]).toEqual([
          "unknown",
          0,
          "unavailable",
          spec.storageGb
        ])
        // The gateway's read (modelFit) reports the same failure, for an installed model.
        yield* st.close
      })
    )
  })
})

const model = (id: string, o: { kind?: string; storage?: number; min?: number; fit?: string; ctx?: number | null }) =>
  ({
    object: "localbase.model",
    id,
    catalog: {
      name: id,
      displayName: id.toUpperCase(),
      kind: o.kind ?? "llm",
      quantization: "Q4",
      summary: "",
      commercialStatus: "open",
      contextWindowTokens: o.ctx ?? null,
      memory: {
        storageEstimateGb: o.storage ?? 1,
        minimumVramEstimateGb: o.min ?? 1,
        fit: { verdict: o.fit ?? "fits", systemMemoryGb: 64, headroomGb: 0 }
      },
      capabilityResolution: { capabilities: [{ id: "text-generation", source: "declared" }], mismatches: [] }
    },
    device: { selected: false, installed: id === "b", runtime: null }
  }) as unknown as Model // a partial projection: the query reads only these fields

describe("query", () => {
  const data = [
    model("a", { storage: 3, min: 9, fit: "tight", ctx: 4096 }),
    model("b", { kind: "stt", storage: 1, min: 2, fit: "fits" }),
    model("c", { storage: 2, min: 30, fit: "wont-fit", ctx: 32768 }),
    model("d", { storage: 2, min: 1, fit: "unknown", ctx: 8192 })
  ]
  const ids = (q: string) => query(data, new URLSearchParams(q)).map((m) => m.id)

  test("filters and sorts", () => {
    expect(ids("")).toEqual(["a", "b", "c", "d"])
    expect(ids("reverse=true")).toEqual(["d", "c", "b", "a"])
    expect(ids("kind=stt,bogus")).toEqual(["b"])
    expect(ids("installed=false")).toEqual(["a", "c", "d"])
    expect(ids("fit=fits&fit=tight")).toEqual(["a", "b"])
    expect(ids("capability=tool-calling")).toEqual([])
    expect(ids("q=+C+")).toEqual(["c"])
    expect(ids("sort=size")).toEqual(["b", "c", "d", "a"])
    expect(ids("sort=memory&reverse=true")).toEqual(["c", "a", "b", "d"])
    expect(ids("sort=fit")).toEqual(["b", "a", "c", "d"])
    expect(ids("sort=context")).toEqual(["c", "d", "a", "b"])
    // A model without a context length stays last either way.
    expect(ids("sort=context&reverse=true")).toEqual(["a", "d", "c", "b"])
    expect(ids("sort=bogus")).toEqual(["a", "b", "c", "d"])
  })
})

describe("wording", () => {
  test("sizes, counts and fits", () => {
    expect(formatGB(2 ** 30 * 1.25)).toBe("1.2 GB")
    expect(formatFileSize(null)).toBe("Unknown size")
    expect(formatFileSize(10)).toBe("1 KB")
    expect(formatFileSize(1536)).toBe("2 KB")
    expect(formatFileSize(5 * 2 ** 20)).toBe("5.0 MB")
    expect(formatFileSize(3 * 2 ** 30)).toBe("3.0 GB")
    expect(thousands(1234567)).toBe("1,234,567")
    expect(thousands(-1000)).toBe("-1,000")
    expect(describeFit("tight", 16, 2.25)).toBe("Tight fit, 2.3 GB to spare of 16 GB")
    expect(describeFit("wont-fit", 16, -4)).toBe("Won't fit, 4 GB short of 16 GB")
  })

  test("mismatches", () => {
    expect(describeMismatch({ id: "tool-calling", declared: true, detected: false, effective: false })).toBe(
      "Tool calling: the catalog lists it, but the installed files don't support it. Treated as unavailable, going by the installed files."
    )
    expect(describeMismatch({ id: "reasoning", declared: false, detected: true, runtime: true, effective: true })).toBe(
      "Reasoning: the catalog doesn't list it, the installed files support it, and the running engine reports it. Treated as available, going by the running engine."
    )
    expect(
      describeMismatch({
        id: "tool-calling",
        declared: true,
        detected: true,
        effective: false,
        unsupportedReason: "It loops"
      })
    ).toBe(
      "Tool calling: verified unsupported. It loops. This holds even though the installed files claim it. Treated as unavailable until a runtime round-trip proves otherwise."
    )
  })

  test("models show of a built-in model", async () => {
    const cat = builtInCatalog()
    const spec = cat.all().find((s) => s.kind === "llm" && s.trust === "qualified")
    if (spec === undefined) throw new Error("no built-in LLM")
    const dir = tempDir()
    const { model: m } = await Effect.runPromise(
      project({ store: undefined, rootDir: dir, config: emptyConfig(), memoryGb: 64, catalog: cat }, spec)
    )
    const lines = detailLines(m, false, true, false, "")
    expect(lines[0]).toBe(m.catalog.displayName)
    expect(lines).toContain("  ID:             " + spec.modelId)
    expect(lines).toContain("  Status:         Not installed · Enabled")
    expect(lines.some((l) => l.startsWith("  This machine:   "))).toBe(true)
    const json = modelJson(m) as { catalog: Record<string, unknown> }
    expect(Object.keys(json.catalog).slice(0, 3)).toEqual(["name", "displayName", "provider"])
    expect(json.catalog["maxOutputTokens"]).toBeNull()
  })
})
