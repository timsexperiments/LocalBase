// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase: diagnostics_archive_test.go, diagnostics_refused_test.go, diagnostics_fit_host_test.go and
// busy_test.go's TestDiagnosticsReportsWhatItCouldNotRead. Bundles are read with unzip(1), as
// test/diagnostics does.
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { loadRoot } from "../../src/catalog/feed.ts"
import { primary } from "../../src/catalog/spec.ts"
import { GIB } from "../../src/memory/estimate.ts"
import type { HostProvider } from "../../src/memory/host.ts"
import { OTEL_ENVIRONMENT_NAMES } from "../../src/obs/otelresolve.ts"
import { fitFor } from "../../src/runtime/fit.ts"
import * as root from "../../src/root/root.ts"
import * as Store from "../../src/store/store.ts"
import { configuredRoot, roomyHost, run, runApp, sandbox } from "./harness.ts"

const box = sandbox()

/** The names in a zip archive, in order. */
const entries = (zip: string): Array<string> =>
  Bun.spawnSync(["unzip", "-Z1", zip]).stdout.toString().trim().split("\n")

/** One file of a zip archive. */
const entry = (zip: string, name: string): string => Bun.spawnSync(["unzip", "-p", zip, name]).stdout.toString()

/** A new bundle's path, in a directory of its own. */
const bundlePath = (): string => {
  const dir = box.path("out")
  mkdirSync(dir, { recursive: true })
  return join(dir, "bundle.zip")
}

/** Go's sizedHost: a unified computer of gib GiB, all of it free. */
const sizedHost = (gib: number): HostProvider => ({
  topology: () => ({ unified: true, systemCapacity: gib * GIB, gpuWorkingSetBytes: gib * GIB }),
  snapshot: Effect.succeed({ available: gib * GIB, pressure: "normal" })
})

const voiceRow = (st: Store.Store, id: string) =>
  st.sql`INSERT INTO tts_custom_voices (id, name, name_key, sha256, size_bytes, duration_ms, created_at, created_by, consent_statement, consent_attested_at)
    VALUES (${"voice_" + id}, ${"Name " + id}, ${"name " + id}, ${id.repeat(64)}, 1000, 5000, '2026-01-01T00:00:00.000Z', 'cli', 'I consent.', '2026-01-01T00:00:00.000Z')`

describe("diagnostics_archive_test.go", () => {
  test("TestDiagnosticsCountsCustomVoices", async () => {
    const dir = await configuredRoot(box.path())
    const count = async () => {
      const bundle = bundlePath()
      const r = await runApp(["--root", dir, "diagnostics", "--output", bundle])
      expect({ code: r.code, out: r.code === 0 ? "" : r.out }).toEqual({ code: 0, out: "" })
      const m = JSON.parse(entry(bundle, "manifest.json")) as { voices: { data: unknown } } // the manifest
      return m.voices.data
    }
    expect(await count()).toEqual({ customVoices: 0 })
    await run(
      Effect.scoped(
        Effect.flatMap(
          Effect.acquireRelease(Store.open(join(dir, "local-base.db")), (s) => Effect.ignore(s.close)),
          (st) => Effect.andThen(voiceRow(st, "a"), voiceRow(st, "b"))
        )
      )
    )
    expect(await count()).toEqual({ customVoices: 2 })
  }, 60_000)
})

describe("diagnostics_refused_test.go", () => {
  // A root that can't be opened still gets a bundle, and it says the database was unreadable. The reason
  // goes only to the person running it: bundles get shared, and the reason holds a path.
  test("TestDiagnosticsOnARefusedRootSaysSoAndKeepsTheReasonOut", async () => {
    const dir = await configuredRoot(join(box.path(), "..", "private-root-name"))
    // A root that stopped cleanly has no -wal of its own, so this one is refused.
    writeFileSync(join(dir, "local-base.db-wal"), new Uint8Array(4096).fill(7), { mode: 0o600 })
    const bundle = bundlePath()
    const r = await runApp(["--root", dir, "diagnostics", "--output", bundle])
    expect({ code: r.code, out: r.code === 0 ? "" : r.out }).toEqual({ code: 0, out: "" })
    const reason = "holds writes that may belong"
    expect(r.stderr).toContain("Could not read this root's database: ")
    expect(r.stderr).toContain(reason)
    expect(r.stdout).not.toContain(reason)
    const names = entries(bundle)
    expect(names).toContain("manifest.json")
    for (const name of names) {
      const body = entry(bundle, name)
      for (const secret of [reason, "private-root-name", "-wal-owner", "Could not read this root"]) {
        expect({ name, secret, held: body.includes(secret) }).toEqual({ name, secret, held: false })
      }
    }
    const manifest = JSON.parse(entry(bundle, "manifest.json")) as {
      database: { available?: boolean; error?: string }
    } // the manifest
    expect(manifest.database.available).toBe(false)
    expect(manifest.database.error).toBe("database_unavailable")
  }, 60_000)
})

describe("diagnostics_fit_host_test.go", () => {
  // The bundle judges the models' fit against the command's host, as models list and show do. Two hosts
  // no machine is both of, 1 GiB and 512 GiB, give the bundle two different figures and verdicts.
  test("TestDiagnosticsJudgesFitOnTheCommandsHost", async () => {
    const dir = await configuredRoot(box.path())
    interface ModelMemory {
      readonly id: string
      readonly memory: { readonly verdict: string; readonly systemMemoryGb: number }
    }
    const bundleOn = async (gib: number): Promise<ReadonlyArray<ModelMemory>> => {
      const bundle = bundlePath()
      const r = await runApp(["--root", dir, "diagnostics", "--output", bundle], sizedHost(gib))
      expect({ gib, code: r.code }).toEqual({ gib, code: 0 })
      const m = JSON.parse(entry(bundle, "manifest.json")) as {
        models: { data: { models: ReadonlyArray<ModelMemory> } }
      } // the manifest
      expect(m.models.data.models.length).toBeGreaterThan(0)
      return m.models.data.models
    }
    // On 1 GiB nothing fits comfortably; on 512 GiB everything does.
    for (const [gib, fits] of [
      [1, false],
      [512, true]
    ] as const) {
      for (const m of await bundleOn(gib)) {
        expect({ gib, id: m.id, gb: m.memory.systemMemoryGb, fits: m.memory.verdict === "fits" }).toEqual({
          gib,
          id: m.id,
          gb: gib,
          fits
        })
      }
    }
  }, 60_000)
})

describe("busy_test.go (diagnostics)", () => {
  test("TestDiagnosticsReportsWhatItCouldNotRead", async () => {
    const dir = box.path()
    const r = await run(root.init(dir))
    writeFileSync(r.db, "this is not a database, and is long enough to be read as one", { mode: 0o600 })
    const bundle = bundlePath()
    const got = await runApp(["--root", dir, "diagnostics", "--output", bundle])
    expect({ code: got.code, out: got.code === 0 ? "" : got.out }).toEqual({ code: 0, out: "" })
    expect(got.out).toContain("Could not read: opening the database:")
    const manifest = entry(bundle, "manifest.json")
    expect(manifest).toContain(`"readProblems"`)
    expect(manifest).toContain("opening the database")
  })
})

/** Go's json.MarshalIndent of a decoded map: keys sorted, and <, > and & escaped. */
const goIndent = (v: unknown): string => {
  const sorted = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(sorted)
    if (typeof x === "object" && x !== null) {
      return Object.fromEntries(
        Object.keys(x)
          .sort()
          .map((k) => [k, sorted((x as Record<string, unknown>)[k])]) // a decoded JSON object
      )
    }
    return x
  }
  return JSON.stringify(sorted(v), null, 2)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
}

describe("diagnostics_golden_test.go", () => {
  // A bundle from a configured root, with a broken catalog entry, a custom voice and a peak seen for the
  // active LLM, is Go's golden one, with what depends on the computer masked.
  test("TestDiagnosticsGolden", async () => {
    const names = [
      ...OTEL_ENVIRONMENT_NAMES,
      "LOCALBASE_CATALOG_FEED_URL",
      "LOCALBASE_TEST_CATALOG_D",
      "XDG_CACHE_HOME"
    ]
    const saved = Object.fromEntries(names.map((k) => [k, process.env[k]]))
    for (const k of names) process.env[k] = ""
    const cache = box.path("cache")
    mkdirSync(cache, { recursive: true })
    process.env["XDG_CACHE_HOME"] = cache
    try {
      const host = roomyHost() // the defaults depend on the memory: these are 64 GiB's
      const dir = await configuredRoot(box.path(), host)
      mkdirSync(join(dir, "catalog.d"), { recursive: true, mode: 0o700 })
      writeFileSync(join(dir, "catalog.d", "broken.json"), "{not json", { mode: 0o600 })
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const st = yield* Effect.acquireRelease(Store.open(join(dir, "local-base.db")), (s) =>
              Effect.ignore(s.close)
            )
            yield* voiceRow(st, "a")
            // A peak seen for the active LLM, at the shape it plans.
            const cfg = yield* st.loadConfig()
            const cat = yield* loadRoot(dir)
            const spec = cat.byId(cfg.active["llm"] ?? "")
            const sha = spec === undefined ? "" : (primary(spec)?.sha256 ?? "")
            if (spec === undefined || sha === "") throw new Error("the active LLM has no artifact hash")
            yield* st.recordObservedPeak({
              modelId: spec.modelId,
              artifactSha256: sha,
              launchShape: fitFor(spec, 0, undefined, [], cat.plannableFeedPeaks(spec)).launchShape,
              peakBytes: 3 * GIB,
              method: "footprint",
              observedAt: "2026-01-01T00:00:00.000Z"
            })
          })
        )
      )
      const bundle = bundlePath()
      const r = await runApp(["--root", dir, "diagnostics", "--output", bundle], host)
      expect({ code: r.code, out: r.code === 0 ? "" : r.out }).toEqual({ code: 0, out: "" })
      const list = entries(bundle)
      const manifest = JSON.parse(entry(bundle, "manifest.json")) as Record<string, unknown> // the manifest
      const masked = "<masked>"
      for (const k of ["generatedAt", "version", "platform", "hardware", "service"]) {
        if (k in manifest) manifest[k] = masked
      }
      const data = (k: string) => {
        const v = manifest[k]
        if (typeof v !== "object" || v === null || !("data" in v)) return undefined
        return typeof v.data === "object" && v.data !== null ? (v.data as Record<string, unknown>) : undefined // JSON
      }
      const logs = data("logs")
      if (logs !== undefined) {
        logs["window"] = masked
        logs["bytes"] = masked
      }
      for (const m of (data("models")?.["models"] ?? []) as Array<{ memory: Record<string, unknown> }>) {
        m.memory["verdict"] = masked
        m.memory["systemMemoryGb"] = masked
      }
      const logLines = entry(bundle, "logs/events.jsonl").split("\n").length - 1
      const text = (r.stdout + "--- stderr\n" + r.stderr)
        .replaceAll(bundle, "<bundle>")
        .replace(/(Memory for [^:]+: [0-9.]+ GB \([^)]*\)), .*/g, "$1, <masked>")
      const got =
        "entries: " +
        list.join(", ") +
        "\nlog lines: " +
        logLines +
        "\n--- manifest.json\n" +
        goIndent(manifest) +
        "\n--- stdout\n" +
        text
      const want = readFileSync(join(import.meta.dir, "testdata", "diagnostics.golden"), "utf8").split("\n")
      // The one difference: the catalog's JSON parser words a syntax error as JavaScriptCore does, not as
      // encoding/json does (the catalog unit's decoder).
      const lines = got
        .replaceAll(
          "invalid JSON (JSON Parse error: Expected '}')",
          "invalid JSON (invalid character 'n' looking for beginning of object key string)"
        )
        .split("\n")
      const differ: Array<string> = []
      for (let i = 0; i < Math.max(want.length, lines.length); i++) {
        if (lines[i] !== want[i]) differ.push(`${i + 1}:\n  want ${want[i]}\n  got  ${lines[i]}`)
      }
      expect(differ).toEqual([])
    } finally {
      for (const k of names) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    }
  }, 60_000)
})

describe("runs_privacy_test.go", () => {
  // A run's checkpoint holds what a model wrote, and a bundle gets shared: none of it goes in. (Go's test
  // also reads the repository's shell tools, which aren't this build's; that half isn't ported.)
  test("TestRunCheckpointsStayOutOfBundles", async () => {
    const dir = await configuredRoot(box.path())
    const secret = "runOutputSecret55"
    mkdirSync(join(dir, "runs"), { recursive: true, mode: 0o700 })
    writeFileSync(
      join(dir, "runs", "run_0123.json"),
      `{"id":"run_0123","owner":"local","status":"in_progress","output":{"content":"${secret}"}}`,
      { mode: 0o600 }
    )
    const bundle = bundlePath()
    const r = await runApp(["--root", dir, "--json", "diagnostics", "--output", bundle])
    expect(r.code).toBe(0)
    expect(r.out).not.toContain(secret)
    for (const name of entries(bundle)) {
      expect({ name, runs: name.includes("runs"), held: entry(bundle, name).includes(secret) }).toEqual({
        name,
        runs: false,
        held: false
      })
    }
    expect(readFileSync(bundle).includes(secret)).toBe(false)
  }, 60_000)
})
