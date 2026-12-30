// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Commands on a database that is busy, unreadable or missing. */
import { mac } from "../memory/memorytest.ts"
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { primary } from "../../src/catalog/spec.ts"
import { ReasonedError } from "../../src/cli/cli.ts"
import { findError } from "../../src/cli/printable.ts"
import { explainError, persistedConfig } from "../../src/cmd/busy.ts"
import { type Env, storeOf } from "../../src/cmd/env.ts"
import { cliFit, cliVoices } from "../../src/cmd/models.ts"
import { readSavedConfig } from "../../src/conf/saved.ts"
import type * as Store from "../../src/store/store.ts"
import { roomyHost, run, sandbox } from "./harness.ts"

const box = sandbox()

test.each([
  ["a file that isn't one", (path: string) => writeFileSync(path, "x".repeat(80), { mode: 0o600 })],
  [
    "a database without its settings",
    (path: string) => {
      const db = new Database(path)
      db.run("DROP TABLE config")
      db.close()
    }
  ]
])("%s is reported, never shown as the default settings", async (_name, spoil) => {
  const cli = await box.root()
  spoil(cli.db)
  const doctor = await cli.fails("OS:", "doctor")
  expect(doctor.stderr).toStartWith("Database: Could not read the settings of ")
  expect(doctor.stdout).not.toContain("Parallel Slots")
  const json = await cli.fails("", "--json doctor")
  const { data } = JSON.parse(json.stdout)
  expect(data.databaseProblem.reason).toBe("database_unreadable")
  expect(data.hardware).toBeDefined()
  expect(data.configuration).toBeUndefined()
  await cli.fails("Could not read", "models show qwen3.5-4b-q4_k_m")
})

test.skipIf(process.getuid?.() === 0)("a database that can't be reached is not a missing one", async () => {
  const dir = box.path()
  mkdirSync(dir)
  writeFileSync(join(dir, "local-base.db"), "x", { mode: 0o600 })
  chmodSync(dir, 0o600) // no search permission
  box.cleanup(() => chmodSync(dir, 0o700))
  expect(await run(Effect.flip(readSavedConfig(dir, undefined)))).toHaveProperty("_tag", "UnreadableSettings")
  expect((await run(readSavedConfig(box.path(), undefined))).config).toBeUndefined()
})

test("doctor reads a root nothing has configured", () => box.noRoot().ok("doctor"))

/** SQLite's own error for a write refused by another connection's write. */
const busyFailure = (): unknown => {
  const path = box.path("busy.db")
  const [holder, other] = [new Database(path, { create: true }), new Database(path)]
  box.cleanup(() => [other, holder].forEach((db) => db.close()))
  holder.run("BEGIN IMMEDIATE")
  other.run("PRAGMA busy_timeout = 0")
  try {
    other.run("BEGIN IMMEDIATE")
  } catch (e) {
    return e
  }
  throw new Error("the second writer was not refused")
}

const catalog = builtInCatalog()

test.each<[string, (e: Env) => Effect.Effect<unknown, unknown>]>([
  [
    "reading the memory peaks seen for",
    (e) =>
      cliFit(
        e,
        mac(64),
        catalog.all().find((s) => primary(s)?.sha256)!
      )
  ],
  [
    "reading the custom voices",
    (e) =>
      cliVoices(
        e,
        catalog.all().find((s) => s.kind === "tts")!
      )
  ],
  ["reading the saved settings", (e) => persistedConfig(storeOf(e))]
])("a busy database says so while %s", async (step, read) => {
  const refused = Effect.fail(busyFailure())
  const answers = { loadConfig: () => refused, voices: () => refused, observedPeaks: () => refused }
  const e = { store: answers as unknown as Store.Store, catalog, host: roomyHost() } as Env
  const explained = explainError(await run(Effect.flip(read(e)))) as Error
  expect(findError(explained, (x): x is ReasonedError => x instanceof ReasonedError)?.reason).toBe("database_busy")
  expect(explained.message).toContain(step)
  expect(explained.message).toContain("The database is busy")
})
