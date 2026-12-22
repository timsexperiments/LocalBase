// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Reads what a command needs without writing the root or the database; without a database the
 * defaults stand in. Kept apart from env.ts, which `serve` reaches and this must not be.
 */
import { Effect } from "effect"
import { existsSync } from "node:fs"
import * as audit from "../audit/audit.ts"
import { unfinishedWrite } from "../backup/secrets.ts"
import { loadRoot } from "../catalog/feed.ts"
import type { Ctx } from "../cli/cli.ts"
import { defaultConfig } from "../conf/conf.ts"
import * as root from "../root/root.ts"
import * as Store from "../store/store.ts"
import { failedRead, persistedConfig, UnreadableSettings } from "./busy.ts"
import { checkOtelEnvironment, type Env, hostFor, memoryGB } from "./env.ts"
import { commandError } from "./errors.ts"

/** How readEnvKeepingProblems reads the root. */
export interface ReadOptions {
  /** Reads the stored settings, not the defaults. */
  readonly persisted: boolean
  /** (tests) Runs just after the database opened, so a writer can arrive then. */
  readonly afterOpen?: Effect.Effect<void> | undefined
}

/**
 * readEnv for doctor, which still has things to say about a database it can't read: the problem is
 * in databaseProblem, with no store and default settings. A store it opens is closed with the scope.
 */
export const readEnvKeepingProblems = Effect.fn("cmd.readEnv")(function* (globalRoot: string, o: ReadOptions) {
  yield* checkOtelEnvironment
  const dir = yield* root.resolve(globalRoot)
  let r = new root.Root(dir)
  const opened = yield* Effect.result(root.open(dir))
  if (opened._tag === "Success") r = opened.success
  else {
    const canon = yield* Effect.result(root.canonical(dir))
    if (canon._tag === "Success") r = new root.Root(canon.success)
  }
  const host = yield* hostFor
  // Read-only, this cannot undo a write a process left unfinished, and what it reads below would
  // quietly be defaults, reported as the real settings.
  const msg = yield* unfinishedWrite(r.dir)
  if (msg !== "") return yield* Effect.fail(commandError(msg))
  const catalog = yield* loadRoot(r.dir)
  const e: Env = {
    databaseProblem: undefined,
    root: r,
    store: undefined,
    catalog,
    config: Store.emptyConfig(),
    host,
    audit: audit.make(r) // a record it can't write is reported on stderr
  }
  let config: Store.Config | undefined
  if (existsSync(r.db)) {
    // There is a database, so it has settings, and defaults reported as if they were those would be
    // wrong, and exit 0.
    const st = yield* Effect.result(Effect.acquireRelease(Store.openReadOnly(r.db), (s) => Effect.ignore(s.close)))
    if (st._tag === "Failure") {
      e.databaseProblem = new UnreadableSettings({
        root: r.dir,
        cause: failedRead("opening the database", st.failure)
      })
    } else {
      e.store = st.success
      if (o.persisted) {
        if (o.afterOpen !== undefined) yield* o.afterOpen
        const read = yield* Effect.result(persistedConfig(st.success))
        if (read._tag === "Failure") {
          yield* Effect.ignore(st.success.close) // read-only
          e.store = undefined
          e.databaseProblem = new UnreadableSettings({ root: r.dir, cause: read.failure })
        } else config = read.success
      }
    }
  }
  e.config = config ?? defaultConfig(r.dir, memoryGB(e), catalog)
  return e
})

/** An env whose database could not be read, as that failure. */
export const withoutProblems = (e: Env): Effect.Effect<Env, unknown> =>
  e.databaseProblem !== undefined ? Effect.fail(e.databaseProblem) : Effect.succeed(e)

/** The environment of listing commands: readEnvKeepingProblems, failing on a database it can't read. */
export const readEnv = (globalRoot: string, persisted: boolean) =>
  Effect.flatMap(readEnvKeepingProblems(globalRoot, { persisted }), withoutProblems)

/** A command that only reads: runs on the environment readEnv gives, closed when it ends. */
export const withReadEnv =
  <A, E, R>(persisted: boolean, run: (c: Ctx, e: Env) => Effect.Effect<A, E, R>) =>
  (c: Ctx) =>
    Effect.scoped(Effect.flatMap(readEnv(c.global.root, persisted), (e) => run(c, e)))
