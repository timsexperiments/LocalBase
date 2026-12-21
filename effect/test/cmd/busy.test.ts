// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase/busy_test.go. A database held busy by another process is Go's own busyread helper
// (busyread.ts).
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as audit from "../../src/audit/audit.ts"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { primary } from "../../src/catalog/spec.ts"
import { ReasonedError } from "../../src/cli/cli.ts"
import { explainError, persistedConfig } from "../../src/cmd/busy.ts"
import { type Env, scopedStore, storeOf } from "../../src/cmd/env.ts"
import { cliFit, cliVoices } from "../../src/cmd/models.ts"
import { readEnvKeepingProblems, withoutProblems } from "../../src/cmd/readenv.ts"
import { findError } from "../../src/cli/printable.ts"
import * as root from "../../src/root/root.ts"
import * as Store from "../../src/store/store.ts"
import { BusyError, ReadError } from "../../src/store/errors.ts"
import { attachedRoot, read, recoveringElsewhere } from "./busyread.ts"
import { roomyHost, runApp, sandbox, run } from "./harness.ts"

const box = sandbox()

const initRoot = async (dir: string) => run(root.init(dir))

describe("busy_test.go", () => {
  // The database turning busy after it opened: the settings must not quietly become the defaults.
  test("TestPersistedConfigOfABusyDatabaseIsAnError", async () => {
    const path = join(await attachedRoot(box.path()), "local-base.db")
    await run(
      Effect.scoped(
        Effect.gen(function* () {
          const st = yield* scopedStore(Store.openReadOnly(path))
          expect(yield* persistedConfig(st)).toBeUndefined() // no settings yet
          yield* Effect.promise(() => recoveringElsewhere(path))
          const busy = yield* Effect.result(persistedConfig(st))
          expect(busy._tag === "Failure" && Store.isBusy(busy.failure)).toBe(true)
        })
      )
    )
  }, 30_000)

  // The same, seen by the command: doctor must not go on to report the defaults.
  test("TestReadEnvStopsWhenTheDatabaseTurnsBusy", async () => {
    const dir = await attachedRoot(box.path())
    const arrive = Effect.asVoid(Effect.promise(() => recoveringElsewhere(join(dir, "local-base.db"))))
    const got = await run(
      Effect.scoped(
        Effect.result(
          Effect.flatMap(readEnvKeepingProblems(dir, { persisted: true, afterOpen: arrive }), withoutProblems)
        )
      )
    )
    expect(got._tag === "Failure" && Store.isBusy(got.failure)).toBe(true)
  }, 30_000)

  test("TestExplainErrorOnlyChangesABusyDatabase", () => {
    const other = new Error("something else")
    expect(explainError(other)).toBe(other)
  })

  // Stopping the service disables it, which is far too much to suggest for a lock that will pass.
  test("TestABusyDatabaseNamesNoCommandToRun", () => {
    expect(new BusyError({ cause: undefined }).message).not.toContain("local-base")
  })

  // A busy read of a model's memory peaks used to give figures with none, and of its voices a page with
  // none, as if nothing had been seen. Each now says which step it was.
  test("TestABusyReadNamesItsStep", async () => {
    const cat = builtInCatalog()
    const all = cat.all()
    const withSHA = all.find((s) => (primary(s)?.sha256 ?? "") !== "")
    const speech = all.find((s) => s.kind === "tts")
    if (withSHA === undefined || speech === undefined) throw new Error("the catalog has no such models")
    const reads: ReadonlyArray<readonly [string, string, (e: Env) => Effect.Effect<unknown, unknown>]> = [
      ["peaks", "reading the memory peaks seen for", (e) => cliFit(e, withSHA, 64)],
      ["voices", "reading the custom voices", (e) => cliVoices(e, speech)],
      ["settings", "reading the saved settings", (e) => persistedConfig(storeOf(e))]
    ]
    for (const [name, step, call] of reads) {
      const { dir, st, hold } = await read(box.path())
      const r = new root.Root(dir)
      const e: Env = {
        databaseProblem: undefined,
        root: r,
        store: st,
        catalog: cat,
        config: Store.emptyConfig(),
        host: roomyHost(),
        audit: audit.make(r)
      }
      const before = await run(Effect.result(call(e)))
      expect({ name, before: before._tag }).toEqual({ name, before: "Success" })
      await hold()
      const after = await run(Effect.result(call(e)))
      if (after._tag !== "Failure") throw new Error(`${name}: no error`)
      expect({ name, busy: Store.isBusy(after.failure) }).toEqual({ name, busy: true })
      const explained = explainError(after.failure)
      const reasoned = findError(explained, (x): x is ReasonedError => x instanceof ReasonedError)
      expect({ name, reason: reasoned?.reason }).toEqual({ name, reason: "database_busy" })
      const said = explained instanceof Error ? explained.message : String(explained)
      expect(said).toContain(step)
      expect(said).toContain("The database is busy")
    }
  }, 60_000)

  // The same habit that has bitten three times: a store read whose error is thrown away reads as nothing
  // there. Go looks for `, _ := st.X(`; here a store call whose failure is ignored or turned into a
  // value. The list would say why each exception is one, and is empty.
  test("TestNoStoreReadThrowsAwayItsError", () => {
    const exceptions = new Map<string, string>()
    const swallowed =
      /(?:e\.store|st|store|storeOf\(e\))\.[a-z]\w*\([^()]*\)\.pipe\(\s*Effect\.(?:ignore|option|orElseSucceed|catch\w*|orElse)\b|Effect\.(?:ignore|option|orElseSucceed)\(\s*(?:e\.store|st|store|storeOf\(e\))\.(?!close\b)[a-z]\w*\(/
    const dir = join(import.meta.dir, "../../src/cmd")
    let checked = 0
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
      checked++
      const m = swallowed.exec(readFileSync(join(dir, f), "utf8"))
      if (m !== null) {
        if (!exceptions.has(f)) throw new Error(`${f} throws away a store error: ${m[0]}`)
      } else if (exceptions.has(f)) throw new Error(`${f} no longer needs its exception`)
    }
    expect(checked).toBeGreaterThanOrEqual(10)
  })

  // doctor on a database it can't read: that first and plain, everything else it can still say, and a
  // failing exit.
  test("TestDoctorReportsAnUnreadableDatabaseAndCarriesOn", async () => {
    const r = await initRoot(box.path())
    writeFileSync(r.db, "this is not a database, and is long enough to be read as one", { mode: 0o600 })
    const text = await runApp(["--root", r.dir, "doctor"])
    expect(text.code).toBe(1)
    expect(text.stderr).toStartWith("Database: Could not read the settings of ")
    expect(text.stderr).toContain("root: opening the database:")
    for (const want of ["LocalBase:", "OS:", "RAM:"]) expect(text.stdout).toContain(want)
    expect(text.stdout).not.toContain("Parallel Slots")

    const js = await runApp(["--root", r.dir, "--json", "doctor"])
    expect(js.code).toBe(1)
    const env = JSON.parse(js.stdout)
    expect(env.data.databaseProblem.reason).toBe("database_unreadable")
    expect(env.data.hardware).toBeDefined()
    expect(env.data.configuration).toBeUndefined()
    // Other commands have nothing to say without it.
    const cat = await runApp(["--root", r.dir, "models", "catalog"])
    expect(cat.code).not.toBe(0)
    expect(cat.out).toContain("opening the database")
  })

  // A database that opens but can't give its settings is the same: the settings exist.
  test("TestSettingsThatCannotBeReadAreAnError", async () => {
    const r = await initRoot(box.path())
    await run(Effect.scoped(Effect.asVoid(scopedStore(Store.open(r.db)))))
    const db = new Database(r.db)
    db.run("DROP TABLE config")
    db.close()
    const got = await run(
      Effect.scoped(Effect.flatMap(scopedStore(Store.openReadOnly(r.db)), (st) => Effect.result(persistedConfig(st))))
    )
    expect(got._tag).toBe("Failure")
    if (got._tag === "Failure") {
      expect(got.failure).toBeInstanceOf(ReadError)
      expect(got.failure.step).toBe("reading the saved settings")
    }
  })

  // No database yet, or none configured, is still the defaults.
  test("TestNoSettingsYetIsStillTheDefaults", async () => {
    const dir = box.path()
    const none = await runApp(["--root", dir, "doctor"])
    expect(none.code).toBe(0)
    const r = await initRoot(dir)
    await run(Effect.scoped(Effect.asVoid(scopedStore(Store.open(r.db)))))
    const empty = await runApp(["--root", r.dir, "doctor"])
    expect(empty.code).toBe(0)
  })
})
