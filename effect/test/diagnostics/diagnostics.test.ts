// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/diagnostics: archive_test.go, diagnostics_test.go, and busy_test.go's reason. */
import { afterAll, describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import {
  boundedDiagnosticLogs,
  databaseProblem,
  diagnosticManagerState,
  type Entry,
  MAX_DIAGNOSTICS_SOURCE,
  outputPath,
  ReadProblems,
  secureParent,
  writeArchive
} from "../../src/diagnostics/diagnostics.ts"

const dirs: Array<string> = []
afterAll(() => {
  for (const d of dirs) {
    fs.chmodSync(d, 0o700)
    fs.rmSync(d, { recursive: true, force: true })
  }
})
const tempDir = () => {
  const d = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-diag-")))
  dirs.push(d)
  return d
}

const entries: ReadonlyArray<Entry> = [
  { name: "manifest.json", data: new TextEncoder().encode(`{"a":1}`) },
  { name: "logs/events.jsonl", data: new TextEncoder().encode("x\n") }
]

const failure = async (path: string, es: ReadonlyArray<Entry> = entries) => {
  const r = await Effect.runPromise(Effect.result(writeArchive(path, es)))
  return Result.isFailure(r) ? r.failure.message : "published"
}

const leftovers = (dir: string) => fs.readdirSync(dir).filter((n) => n.startsWith(".localbase-diagnostics-"))

describe("the archive", () => {
  test("is published safely", async () => {
    const dir = tempDir()
    const path = join(dir, "bundle.zip")
    const size = await Effect.runPromise(writeArchive(path, entries))
    const st = fs.statSync(path)
    expect(st.mode & 0o777).toBe(0o600)
    expect(st.size).toBe(size)
    const list = Bun.spawnSync(["unzip", "-Z1", path]).stdout.toString().trim().split("\n")
    expect(list).toEqual(["manifest.json", "logs/events.jsonl"])
    expect(Bun.spawnSync(["unzip", "-p", path, "logs/events.jsonl"]).stdout.toString()).toBe("x\n")
    expect(Bun.spawnSync(["unzip", "-v", path]).stdout.toString()).toContain("Defl")
    expect(leftovers(dir)).toEqual([])

    expect(await failure(path)).toBe("Secure diagnostics archive publication; output already exists failed.")
    expect(leftovers(dir)).toEqual([])
    const link = join(tempDir(), "link")
    fs.symlinkSync(dir, link)
    expect(await failure(join(link, "other.zip"))).toBe("Secure diagnostics directory open failed.")
    expect(await failure(join(dir, "missing", "b.zip"))).toBe("Secure diagnostics directory open failed.")
    expect(await failure(join("relative", "b.zip"))).toBe("Secure output parent is invalid.")
    const ro = join(dir, "ro")
    fs.mkdirSync(ro, { mode: 0o500 })
    if (process.getuid?.() !== 0) {
      expect(await failure(join(ro, "b.zip"))).toBe("Secure diagnostics temporary file creation failed.")
      expect(leftovers(ro)).toEqual([])
    }
    fs.chmodSync(ro, 0o700)
    const big = [{ name: "big", data: new Uint8Array(MAX_DIAGNOSTICS_SOURCE + 1) }]
    expect(await failure(join(dir, "big.zip"), big)).toBe("Diagnostics archive exceeds the uncompressed size limit.")
    // macOS's /tmp is /private/tmp: the alias is read as its target, not refused as a link.
    if (process.platform === "darwin") expect(await Effect.runPromise(secureParent("/tmp"))).toBe("/private/tmp")
    expect((await Effect.runPromise(secureParent(dir + "/"))).endsWith(basename(dir))).toBe(true)
  })
})

test("an unfinished write wins in the manifest", () => {
  for (const [openFailed, unfinished, want] of [
    [false, false, ""],
    [true, false, "database_unavailable"],
    [false, true, "unfinished_write"],
    [true, true, "unfinished_write"]
  ] as const) {
    expect(databaseProblem(openFailed, unfinished)).toBe(want)
  }
})

test("a busy read is named as busy, and other reasons lose the root's path", () => {
  const dir = tempDir()
  const db = join(dir, "x.db")
  const a = new Database(db)
  a.run("CREATE TABLE t (x)")
  a.run("BEGIN EXCLUSIVE")
  const b = new Database(db)
  b.run("PRAGMA busy_timeout = 0")
  let busy: unknown
  try {
    b.query("SELECT * FROM t").all()
  } catch (e) {
    busy = e
  }
  a.run("ROLLBACK")
  a.close()
  b.close()
  const p = new ReadProblems(dir)
  p.add("reading the memory peaks seen for m", busy)
  p.add("reading the saved settings", new Error(`open ${dir}/local-base.db: no`))
  expect(p.text).toEqual([
    "reading the memory peaks seen for m: the database is busy",
    "reading the saved settings: open <root>/local-base.db: no"
  ])
})

test("the output path", () => {
  const cwd = tempDir()
  const ok = (requested: string) => Result.getOrThrow(outputPath(requested, cwd))
  const refusal = (requested: string) =>
    Result.match(outputPath(requested, cwd), { onSuccess: () => "", onFailure: (e) => e.message })
  expect(ok("out.zip")).toBe(join(cwd, "out.zip"))
  expect(ok("")).toMatch(
    /\/localbase-diagnostics-\d+-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.zip$/
  )
  expect(refusal("out.tar")).toBe("Diagnostics output must end in .zip.")
  expect(refusal("a\nb.zip")).toBe("Diagnostics output path contains invalid characters.")
  expect(outputPath("out.tar", cwd).pipe(Result.isFailure)).toBe(true)
})

test("the service manager's state and the log window", () => {
  expect(diagnosticManagerState("running")).toBe(true)
  expect(diagnosticManagerState("")).toBe(false)
  expect(diagnosticManagerState("a b")).toBe(false)
  expect(diagnosticManagerState("x".repeat(129))).toBe(false)
  const r = boundedDiagnosticLogs([])
  expect(Result.isSuccess(r) && r.success.chosen.length).toBe(0)
})

test("collect makes a manifest of what it could read", async () => {
  const { init } = await import("../../src/root/root.ts")
  const Store = await import("../../src/store/store.ts")
  const { emptyConfig } = await import("../../src/store/config.ts")
  const { StepHost, run } = await import("../runtime/llmtest.ts")
  const { collect } = await import("../../src/diagnostics/diagnostics.ts")
  const r = await Effect.runPromise(init(tempDir()))
  const { loadRoot } = await import("../../src/catalog/feed.ts")
  const model = (await Effect.runPromise(loadRoot(r.dir))).all().find((s) => s.kind === "llm")?.modelId ?? ""
  const st = await Effect.runPromise(Store.open(r.db))
  await Effect.runPromise(
    st.saveConfig({
      ...emptyConfig(),
      root: r.dir,
      active: { llm: model },
      selected: { llm: [model] }
    })
  )
  await Effect.runPromise(st.close)
  const b = await run(collect(r.dir, undefined, new StepHost(64)))
  const manifest = JSON.parse(new TextDecoder().decode(b.entries[0]?.data))
  expect(manifest.schemaVersion).toBe(1)
  expect(manifest.configuration.available).toBe(true)
  expect(manifest.configuration.data.activeModels.llm).toBe(model)
  expect(manifest.models.available).toBe(true)
  expect(manifest.models.data.models.map((m: { id: string }) => m.id)).toContain(model)
  expect(manifest.service).toEqual({ available: false, error: "service_unavailable" })
  expect(manifest.voices).toEqual({ available: true, data: { customVoices: 0 } })
  expect(manifest.logs.available).toBe(true)
  expect(JSON.stringify(manifest)).not.toContain(r.dir)
  expect(b.entries[1]?.name).toBe("logs/events.jsonl")
}, 60_000)
