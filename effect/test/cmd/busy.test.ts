// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { writeFileSync } from "node:fs"
import * as audit from "../../src/audit/audit.ts"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { primary } from "../../src/catalog/spec.ts"
import { ReasonedError } from "../../src/cli/cli.ts"
import { findError } from "../../src/cli/printable.ts"
import { explainError, persistedConfig } from "../../src/cmd/busy.ts"
import { type Env, scopedStore, storeOf } from "../../src/cmd/env.ts"
import { cliFit, cliVoices } from "../../src/cmd/models.ts"
import * as root from "../../src/root/root.ts"
import { BusyError, ReadError } from "../../src/store/errors.ts"
import * as Store from "../../src/store/store.ts"
import { roomyHost, run, runApp, sandbox } from "./harness.ts"

const box = sandbox()

const storedRoot = async () => {
  const r = await run(root.init(box.path()))
  await run(Effect.scoped(Effect.asVoid(scopedStore(Store.open(r.db)))))
  return r
}

/** SQLite's own error for a write refused by another connection's write. */
const busyFailure = (path: string): unknown => {
  const holder = new Database(path, { create: true })
  const other = new Database(path)
  try {
    holder.run("BEGIN IMMEDIATE")
    other.run("PRAGMA busy_timeout = 0")
    other.run("BEGIN IMMEDIATE")
  } catch (e) {
    return e
  } finally {
    other.close()
    holder.close()
  }
  throw new Error("the second writer was not refused")
}

const cat = builtInCatalog()
const withWeights = cat.all().find((s) => (primary(s)?.sha256 ?? "") !== "")!
const speech = cat.all().find((s) => s.kind === "tts")!

describe("a busy database", () => {
  test.each<[string, string, (e: Env) => Effect.Effect<unknown, unknown>]>([
    ["peaks", "reading the memory peaks seen for", (e) => cliFit(e, withWeights, 64)],
    ["voices", "reading the custom voices", (e) => cliVoices(e, speech)],
    ["settings", "reading the saved settings", (e) => persistedConfig(storeOf(e))]
  ])("a busy read of the %s names its step", async (_name, step, read) => {
    const r = new root.Root(box.path())
    await run(root.init(r.dir))
    const refused = Effect.fail(busyFailure(`${r.dir}/busy.db`))
    const e: Env = {
      databaseProblem: undefined,
      root: r,
      store: {
        loadConfig: () => refused,
        voices: () => refused,
        observedPeaks: () => refused
      } as unknown as Store.Store,
      catalog: cat,
      config: Store.emptyConfig(),
      host: roomyHost(),
      audit: audit.make(r)
    }
    const got = await run(Effect.result(read(e)))
    if (got._tag !== "Failure") throw new Error("no error")
    expect(Store.isBusy(got.failure)).toBe(true)
    const explained = explainError(got.failure)
    expect(findError(explained, (x): x is ReasonedError => x instanceof ReasonedError)?.reason).toBe("database_busy")
    expect((explained as Error).message).toContain(step)
    expect((explained as Error).message).toContain("The database is busy")
  })

  test("only a busy database is reworded, and no command is suggested", () => {
    const other = new Error("something else")
    expect(explainError(other)).toBe(other)
    // Stopping the service disables it, far too much to suggest for a lock that will pass.
    expect(new BusyError({ cause: undefined }).message).not.toContain("local-base")
  })
})

describe("an unreadable database", () => {
  test("doctor reports it first, carries on and fails", async () => {
    const r = await run(root.init(box.path()))
    writeFileSync(r.db, "this is not a database, and is long enough to be read as one", { mode: 0o600 })
    const text = await runApp(["--root", r.dir, "doctor"])
    expect(text.code).toBe(1)
    expect(text.stderr).toStartWith("Database: Could not read the settings of ")
    for (const want of ["LocalBase:", "OS:", "RAM:"]) expect(text.stdout).toContain(want)
    expect(text.stdout).not.toContain("Parallel Slots")

    const json = await runApp(["--root", r.dir, "--json", "doctor"])
    expect(json.code).toBe(1)
    const { data } = JSON.parse(json.stdout)
    expect(data.databaseProblem.reason).toBe("database_unreadable")
    expect(data.hardware).toBeDefined()
    expect(data.configuration).toBeUndefined()
    // Other commands have nothing to say without it.
    const listing = await runApp(["--root", r.dir, "models", "catalog"])
    expect(listing.code).not.toBe(0)
    expect(listing.out).toContain("opening the database")
  })

  test("settings that cannot be read are an error", async () => {
    const r = await storedRoot()
    const db = new Database(r.db)
    db.run("DROP TABLE config")
    db.close()
    const got = await run(
      Effect.scoped(Effect.flatMap(scopedStore(Store.openReadOnly(r.db)), (st) => Effect.result(persistedConfig(st))))
    )
    expect(got._tag === "Failure" && got.failure).toBeInstanceOf(ReadError)
  })

  test("a root with no settings yet reads as the defaults", async () => {
    const dir = box.path()
    expect((await runApp(["--root", dir, "doctor"])).code).toBe(0)
    const r = await storedRoot()
    expect((await runApp(["--root", r.dir, "doctor"])).code).toBe(0)
  })
})
