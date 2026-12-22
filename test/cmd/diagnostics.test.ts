// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import type * as Store from "../../src/store/store.ts"
import { type Cli, hostOf, sandbox } from "./harness.ts"

const box = sandbox()

const unzip = (...args: Array<string>) => Bun.spawnSync(["unzip", ...args]).stdout.toString()

/** Makes a bundle, and reads it: its manifest and every file by name. */
const bundleOf = async (cli: Cli) => {
  const path = box.path("bundle.zip")
  const ran = await cli.run("diagnostics --output", path)
  expect({ code: ran.code, out: ran.code === 0 ? "" : ran.out }).toEqual({ code: 0, out: "" })
  const names = unzip("-Z1", path).trim().split("\n")
  const files = Object.fromEntries(names.map((name) => [name, unzip("-p", path, name)]))
  /** Fails if any file, its name or the archive's bytes hold one of these. */
  const expectWithout = (...secrets: Array<string>) => {
    for (const secret of secrets) {
      expect(readFileSync(path).includes(secret)).toBe(false)
      expect(Object.entries(files).filter(([name, body]) => name.includes(secret) || body.includes(secret))).toEqual([])
    }
  }
  return { ran, manifest: JSON.parse(files["manifest.json"] ?? ""), expectWithout }
}

const addVoice = (st: Store.Store, id: string) =>
  Effect.asVoid(st.sql`INSERT INTO tts_custom_voices (id, name, name_key, sha256, size_bytes, duration_ms, created_at, created_by, consent_statement, consent_attested_at)
    VALUES (${"voice_" + id}, ${"Name " + id}, ${"name " + id}, ${id.repeat(64)}, 1000, 5000, '2026-01-01T00:00:00.000Z', 'cli', 'I consent.', '2026-01-01T00:00:00.000Z')`)

// Bundles get shared.
test("a bundle counts voices without naming them, and leaves out what models wrote", async () => {
  const cli = await box.root()
  await cli.store((st) => Effect.andThen(addVoice(st, "a"), addVoice(st, "b")))
  mkdirSync(join(cli.dir, "runs"), { recursive: true, mode: 0o700 })
  const run = `{"id":"run_0123","owner":"local","status":"in_progress","output":{"content":"runOutputSecret55"}}`
  writeFileSync(join(cli.dir, "runs", "run_0123.json"), run, { mode: 0o600 })
  const { manifest, expectWithout } = await bundleOf(cli)
  expect(manifest.voices.data).toEqual({ customVoices: 2 })
  expectWithout("Name a", "runOutputSecret55", "run_0123")
}, 60_000)

test("a refused database still gives a bundle, and only the person running it sees why", async () => {
  const cli = await box.root()
  // A root that stopped cleanly has no -wal of its own, so this one is refused.
  writeFileSync(`${cli.db}-wal`, new Uint8Array(4096).fill(7), { mode: 0o600 })
  const { ran, manifest, expectWithout } = await bundleOf(cli)
  const reason = "holds writes that may belong"
  expect(ran.stderr).toContain("Could not read this root's database: ")
  expect(ran.stderr).toContain(reason)
  expect(ran.stdout).not.toContain(reason)
  expect(manifest.database).toMatchObject({ available: false, error: "database_unavailable" })
  expectWithout(reason, "-wal-owner", "Could not read this root", box.dir)
}, 60_000)

test("a bundle says what it could not read", async () => {
  const cli = await box.root()
  writeFileSync(cli.db, "this is not a database, and is long enough to be read as one", { mode: 0o600 })
  const { ran, manifest } = await bundleOf(cli)
  expect(ran.out).toContain("Could not read: opening the database:")
  expect(JSON.stringify(manifest.readProblems)).toContain("opening the database")
})

test("a bundle judges each model's fit on the command's computer", async () => {
  const cli = await box.root()
  for (const [gib, fits] of [
    [1, false],
    [512, true]
  ] as const) {
    const { manifest } = await bundleOf(cli.on(hostOf(gib)))
    const models: Array<{ memory: { verdict: string; systemMemoryGb: number } }> = manifest.models.data.models
    expect(models.length).toBeGreaterThan(0)
    for (const { memory } of models) expect([memory.systemMemoryGb, memory.verdict === "fits"]).toEqual([gib, fits])
  }
}, 60_000)
