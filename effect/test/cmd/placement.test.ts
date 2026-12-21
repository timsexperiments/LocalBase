// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase: placement_test.go, placement_pending_test.go, placement_refused_test.go,
// placement_reserve_test.go, models_status_test.go's TestModelsPlacementCLI, import_sizes_test.go and
// model_id_rule_test.go.
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { openEnv, TestHost } from "../../src/cmd/env.ts"
import { openLibrary } from "../../src/cmd/imports.ts"
import { fitLine, placementLLM } from "../../src/cmd/placement.ts"
import { Controller } from "../../src/memory/controller.ts"
import { writeMoEGGUF } from "../placement/placementtest.ts"
import { configuredRoot, roomyHost, run, runApp, sandbox } from "./harness.ts"

const box = sandbox()

const MODEL = "qwen3.5-4b-q4_k_m"

/** The built-in entry's primary file: its name and expected size. */
const primaryFile = (): { readonly filename: string; readonly expectedSizeBytes: number } => {
  const spec = JSON.parse(
    readFileSync(join(import.meta.dir, `../../../internal/catalog/data/llm/${MODEL}.json`), "utf8")
  ) as { artifacts: Array<{ role: string; filename: string; expectedSizeBytes: number }> } // a catalog entry
  const p = spec.artifacts.find((a) => a.role === "primary")
  if (p === undefined) throw new Error("no primary file")
  return p
}

/** A configured root with the built-in model's weights in place (a header, sparse to its size). */
const rootWithWeights = async () => {
  const host = roomyHost()
  const dir = await configuredRoot(box.path(), host)
  const p = primaryFile()
  mkdirSync(join(dir, "models", "llm"), { recursive: true, mode: 0o700 })
  writeMoEGGUF(join(dir, "models", "llm", p.filename), p.expectedSizeBytes)
  return { dir, host }
}

interface Envelope {
  readonly data?: Record<string, unknown>
  readonly error?: { readonly message?: string }
}

const firstLine = (out: string): Envelope => {
  try {
    return JSON.parse(out.split("\n")[0] ?? "") as Envelope // the envelope
  } catch {
    return {}
  }
}

const field = (d: Record<string, unknown> | undefined, k: string, f: string): unknown => {
  const v = d?.[k]
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>)[f] : undefined // JSON
}

describe("placement_test.go", () => {
  test("TestFitLineUsesAdmissionMath", () => {
    let got = fitLine(8_266_688_480, 16_759_390_208, 8_589_934_592)
    expect(got).toContain("Does not fit")
    expect(got).toContain("needs 7.7 GB")
    expect(got).toContain("keeping 8.0 GB")
    got = fitLine(2 ** 30, 64 * 2 ** 30, 8 * 2 ** 30)
    expect(got).toContain("Fits, 55.0 GB to spare of 64.0 GB after keeping 8.0 GB")
  })
})

describe("models_status_test.go (placement)", () => {
  test("TestModelsPlacementCLI", async () => {
    const { dir, host } = await rootWithWeights()
    const placement = async (...args: Array<string>) => {
      const r = await runApp(["--root", dir, "--json", "models", "placement", MODEL, ...args], host)
      const env = firstLine(r.out)
      return { code: r.code, data: env.data, message: env.error?.message ?? "" }
    }
    let got = await placement()
    expect([got.code, field(got.data, "requested", "mode")]).toEqual([0, "auto"])
    got = await placement("--mode", "cpu")
    expect([got.code, field(got.data, "requested", "mode"), field(got.data, "next", "gpuLayers")]).toEqual([
      0,
      "cpu",
      0
    ])
    got = await placement("--context-size", "16384")
    expect([
      got.code,
      field(got.data, "requested", "contextSize"),
      field(got.data, "requested", "contextMode")
    ]).toEqual([0, 16384, "explicit"])
    // Not applicable on this test machine (unified memory or no GPU).
    got = await placement("--mode", "custom", "--cpu-moe-layers", "1")
    expect(got.code).not.toBe(0)
    expect(got.message).not.toBe("")
    got = await placement("--reset")
    expect([got.code, field(got.data, "requested", "mode")]).toEqual([0, "auto"])
    got = await placement("--mode", "fastest")
    expect(got.code).not.toBe(0)
    expect(got.message).toContain("auto, gpu, cpu or custom")
    // models show prints the Placement block in text, not in its JSON.
    const text = await runApp(["--root", dir, "models", "show", MODEL], host)
    expect(text.out).toContain("Placement")
    expect(text.out).toContain("shared by all models")
    const js = await runApp(["--root", dir, "--json", "models", "show", MODEL], host)
    expect(js.out).not.toContain("placement")
  }, 60_000)
})

describe("placement_refused_test.go", () => {
  test("TestARefusedPlacementSavesNoContextSize", async () => {
    const { dir, host } = await rootWithWeights()
    const contextSize = async () =>
      field(
        firstLine((await runApp(["--root", dir, "--json", "models", "placement", MODEL], host)).out).data,
        "requested",
        "contextSize"
      )
    const before = await contextSize()
    // CPU expert layers don't apply on the test machines (unified memory or no GPU), so this is refused.
    const r = await runApp(
      [
        "--root",
        dir,
        "--json",
        "models",
        "placement",
        MODEL,
        "--mode",
        "custom",
        "--cpu-moe-layers",
        "1",
        "--context-size",
        "4096"
      ],
      host
    )
    expect(r.code).not.toBe(0)
    const after = await contextSize()
    expect(after).toEqual(before)
    expect(after).not.toBe(4096)
  }, 60_000)
})

describe("placement_pending_test.go", () => {
  test("TestModelsPlacementTakesTheGatewaysPendingAnswer", async () => {
    const host = roomyHost()
    const dir = await configuredRoot(box.path(), host)
    for (const pending of [true, false]) {
      const gw = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (req) => {
          const path = new URL(req.url).pathname
          if (path === "/_localbase/instance") return Response.json({ instanceId: "id", rootHash: "hash" })
          if (path === "/_localbase/placement-state") {
            return Response.json({
              loading: false,
              loaded: true,
              resolved: { mode: "auto" },
              loadedRequest: { mode: "auto" },
              pendingNextLoad: pending
            })
          }
          return new Response(null, { status: 404 })
        }
      })
      try {
        const lock = join(dir, "runtime", "gateway.lock")
        mkdirSync(lock, { recursive: true, mode: 0o700 })
        writeFileSync(
          join(lock, "owner.json"),
          JSON.stringify({
            version: 2,
            instanceId: "id",
            root: dir,
            rootHash: "hash",
            pid: process.pid,
            startedAt: "2026-11-06T00:00:00Z",
            host: "127.0.0.1",
            port: gw.port,
            instanceToken: "the-token"
          }),
          { mode: 0o600 }
        )
        const r = await runApp(["--root", dir, "--json", "models", "placement", MODEL], host)
        expect({ pending, code: r.code, got: firstLine(r.out).data?.["pendingNextLoad"] }).toEqual({
          pending,
          code: 0,
          got: pending
        })
      } finally {
        void gw.stop(true)
      }
    }
  }, 60_000)
})

describe("placement_reserve_test.go", () => {
  test("TestPlacementLLMKeepsTheConfiguredReserve", async () => {
    const host = roomyHost()
    const dir = await configuredRoot(box.path(), host)
    const { got, want, none } = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const opened = yield* openEnv(dir)
          const e = {
            ...opened,
            config: { ...opened.config, systemReserve: { ...opened.config.systemReserve, percent: 30, minimumGb: 3 } }
          }
          const lib = yield* openLibrary(e)
          const { mem } = yield* placementLLM(e, lib)
          const want = (yield* Controller.make(host, { percent: 30, minimumGB: 3 }, false)).reserveBytes()
          const none = (yield* Controller.make(host, { percent: 0, minimumGB: 0 }, false)).reserveBytes()
          return { got: mem.reserveBytes(), want, none }
        }).pipe(Effect.provideService(TestHost, host))
      )
    )
    expect(got).toBe(want)
    expect(got).not.toBe(none)
  }, 60_000)
})

describe("import_sizes_test.go", () => {
  test("TestModelsImportSaysSizesInTheOneFormat", async () => {
    const dir = await configuredRoot(box.path())
    const weights = join(dir, "..", "sizes-q4_k_m.gguf")
    writeMoEGGUF(weights, 3 * 2 ** 30 + 300 * 2 ** 20) // sparse: 3.29 GiB on paper
    const r = await runApp(["--root", dir, "models", "import", weights, "--task", "chat", "--id", "sizes", "--dry-run"])
    expect(r.code).toBe(0)
    expect(r.out).toContain("sizes-q4_k_m.gguf (weights, 3.3 GiB, ")
    expect(r.out).toContain("Total: 3.3 GiB\n")
    expect(r.out).not.toContain("3.29")
  }, 60_000)
})

describe("model_id_rule_test.go", () => {
  test("TestModelsAddIDIsTheOneRule", async () => {
    let asked = 0
    const hub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        asked++
        return new Response(null, { status: 404 })
      }
    })
    const saved = { hf: process.env["HF_ENDPOINT"], cache: process.env["XDG_CACHE_HOME"] }
    process.env["HF_ENDPOINT"] = `http://127.0.0.1:${hub.port}`
    process.env["XDG_CACHE_HOME"] = box.path("cache")
    try {
      const dir = await configuredRoot(box.path())
      const refused = "id: use lowercase letters, digits, '.', '_' and '-'"
      for (const id of ["a".repeat(129), "Upper", "-lead", "has space"]) {
        const before = asked
        const r = await runApp(["--root", dir, "models", "add", "hf:org/repo-GGUF", "--id=" + id])
        expect({ id, code: r.code, refused: r.out.includes(refused), asked: asked - before }).toEqual({
          id,
          code: 2,
          refused: true,
          asked: 0
        })
      }
      // 128 characters pass the id check and go on to the Hub (here a 404).
      const before = asked
      const r = await runApp(["--root", dir, "models", "add", "hf:org/repo-GGUF", "--id", "a".repeat(128)])
      expect(r.out).not.toContain(refused)
      expect(asked).toBeGreaterThan(before)
    } finally {
      void hub.stop(true)
      for (const [k, v] of [
        ["HF_ENDPOINT", saved.hf],
        ["XDG_CACHE_HOME", saved.cache]
      ] as const) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  }, 60_000)
})
