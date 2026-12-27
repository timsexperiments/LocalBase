// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The diagnostics bundle: how the archive is published, what the manifest says, and what never enters it. */
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { loadRoot } from "../../src/catalog/feed.ts"
import {
  collect,
  databaseProblem,
  diagnosticManagerState,
  type Entry,
  MAX_DIAGNOSTICS_SOURCE,
  outputPath,
  ReadProblems,
  secureParent,
  writeArchive
} from "../../src/diagnostics/diagnostics.ts"
import { emptyConfig } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import { cleanUpAfterAll, mode, newRoot, tempDir } from "../root/helpers.ts"
import { run, StepHost } from "../runtime/llmtest.ts"

cleanUpAfterAll()

const text = (s: string) => new TextEncoder().encode(s)
const entries: ReadonlyArray<Entry> = [
  { name: "manifest.json", data: text(`{"a":1}`) },
  { name: "logs/events.jsonl", data: text("x\n") }
]
const unzip = (...args: ReadonlyArray<string>) => Bun.spawnSync(["unzip", ...args]).stdout.toString()

describe("the archive", () => {
  test("is a private compressed ZIP of the entries", async () => {
    const dir = tempDir()
    const path = join(dir, "bundle.zip")
    expect(await Effect.runPromise(writeArchive(path, entries))).toBe(fs.statSync(path).size)
    expect(mode(path)).toBe(0o600)
    expect(unzip("-Z1", path)).toBe("manifest.json\nlogs/events.jsonl\n")
    expect(unzip("-p", path, "logs/events.jsonl")).toBe("x\n")
    expect(fs.readdirSync(dir)).toEqual(["bundle.zip"])
  })

  const oversized = [{ name: "big", data: new Uint8Array(MAX_DIAGNOSTICS_SOURCE + 1) }]
  test.each<[string, (dir: string) => string, string, ReadonlyArray<Entry>?]>([
    [
      "over a file that exists",
      (dir) => {
        fs.writeFileSync(join(dir, "b.zip"), "mine")
        return join(dir, "b.zip")
      },
      "Secure diagnostics archive publication; output already exists failed."
    ],
    [
      "through a linked folder",
      (dir) => {
        fs.symlinkSync(tempDir(), join(dir, "link"))
        return join(dir, "link", "b.zip")
      },
      "Secure diagnostics directory open failed."
    ],
    ["in a missing folder", (dir) => join(dir, "missing", "b.zip"), "Secure diagnostics directory open failed."],
    ["at a relative path", () => join("relative", "b.zip"), "Secure output parent is invalid."],
    [
      "in a read-only folder",
      (dir) => {
        fs.chmodSync(dir, 0o500)
        return join(dir, "b.zip")
      },
      "Secure diagnostics temporary file creation failed."
    ],
    ["past its size limit", (dir) => join(dir, "b.zip"), "exceeds the uncompressed size limit.", oversized]
  ])("is not written %s", async (_, place, message, contents = entries) => {
    const dir = tempDir()
    const path = place(dir)
    const before = fs.readdirSync(dir)
    const written = await Effect.runPromise(Effect.flip(writeArchive(path, contents)))
    expect(written.message).toContain(message)
    expect(fs.readdirSync(dir)).toEqual(before)
    if (before.includes("b.zip")) expect(fs.readFileSync(path, "utf8")).toBe("mine")
  })

  test.if(process.platform === "darwin")("may go in /tmp, which macOS links to /private/tmp", async () => {
    expect(await Effect.runPromise(secureParent("/tmp"))).toBe("/private/tmp")
  })

  test.each([
    ["out.zip", /\/out\.zip$/],
    ["", /\/localbase-diagnostics-\d+-[0-9a-f-]{36}\.zip$/],
    ["out.tar", "Diagnostics output must end in .zip."],
    ["a\nb.zip", "Diagnostics output path contains invalid characters."]
  ])("output path %j", (requested, want) => {
    const said = Result.match(outputPath(requested, tempDir()), { onSuccess: (p) => p, onFailure: (e) => e.message })
    expect(said).toMatch(want)
  })
})

describe("the manifest", () => {
  test.each([
    [false, false, ""],
    [true, false, "database_unavailable"],
    [false, true, "unfinished_write"],
    [true, true, "unfinished_write"]
  ])("database unreadable %p, write unfinished %p: %j", (openFailed, unfinished, want) => {
    expect(databaseProblem(openFailed, unfinished)).toBe(want)
  })

  test.each([
    ["running", true],
    ["", false],
    ["a b", false],
    ["x".repeat(129), false]
  ])("service manager state %j may be shown: %p", (state, shown) => {
    expect(diagnosticManagerState(state)).toBe(shown)
  })

  test("names a busy database, and drops the root's path from other reasons", () => {
    const path = join(tempDir(), "x.db")
    using holder = new Database(path)
    using reader = new Database(path)
    holder.run("BEGIN EXCLUSIVE")
    const problems = new ReadProblems("/the/root")
    try {
      reader.run("SELECT * FROM sqlite_master")
    } catch (locked) {
      problems.add("peaks", locked)
    }
    problems.add("settings", new Error("open /the/root/local-base.db: no"))
    expect(problems.text).toEqual(["peaks: the database is busy", "settings: open <root>/local-base.db: no"])
  })
})

describe("collect", () => {
  const configuredRoot = async () => {
    const dir = newRoot()
    const model = (await Effect.runPromise(loadRoot(dir))).all().find((s) => s.kind === "llm")!.modelId
    const st = await Effect.runPromise(Store.open(join(dir, "local-base.db")))
    const config = {
      ...emptyConfig(),
      root: dir,
      active: { llm: model },
      selected: { llm: [model] },
      otelEndpoint: "https://collector.example",
      otelHeaders: "authorization=planted-secret-header"
    }
    await Effect.runPromise(st.saveConfig(config))
    await Effect.runPromise(st.close)
    return { dir, model }
  }
  const bundle = async (dir: string) => {
    const { entries } = await run(collect(dir, undefined, new StepHost(64)))
    const [manifest, logs] = entries.map((e) => new TextDecoder().decode(e.data))
    return { manifest: JSON.parse(manifest!), logs: logs!, all: manifest! + logs! }
  }

  test("reports what it could read, and says what it couldn't", async () => {
    const { dir, model } = await configuredRoot()
    const { manifest } = await bundle(dir)
    expect(manifest).toMatchObject({
      schemaVersion: 1,
      configuration: { available: true, data: { activeModels: { llm: model } } },
      models: { available: true, data: { models: [{ id: model, selected: true, complete: false }] } },
      service: { available: false, error: "service_unavailable" },
      observability: { available: true, data: { enabled: true, endpoint: "https://collector.example/" } },
      voices: { available: true, data: { customVoices: 0 } },
      logs: { available: true }
    })
  })

  test("reports a damaged database instead of failing", async () => {
    const { dir } = await configuredRoot()
    fs.writeFileSync(join(dir, "local-base.db"), "not a database")
    const { manifest } = await bundle(dir)
    expect(manifest).toMatchObject({
      configuration: { available: false },
      database: { available: false, error: "database_unavailable" }
    })
  })

  test("never holds the root's path or a stored secret", async () => {
    const { dir } = await configuredRoot()
    fs.mkdirSync(join(dir, "catalog.d"), { recursive: true })
    fs.chmodSync(join(dir, "catalog.d"), 0)
    const { manifest, all } = await bundle(dir)
    expect(JSON.stringify(manifest.models.data.catalogIssues)).toContain("<root>/catalog.d")
    expect(all).not.toContain(dir)
    expect(all).not.toContain("planted-secret")
  })
})
