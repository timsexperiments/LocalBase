// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Reading a root's saved configuration without writing anything, and telling an unreadable one from a missing one. */
import { Data, Effect, Result } from "effect"
import { statSync } from "node:fs"
import { unfinishedWrite } from "../backup/secrets.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { errorText } from "../shared/errors.ts"
import { isObject } from "../shared/guards.ts"
import * as Store from "../store/store.ts"
import { summary, validateModels } from "./conf.ts"

/** Settings that are there and couldn't be read. Its cause is what failed, so a busy database is still told apart. */
export class UnreadableSettings extends Data.TaggedError("UnreadableSettings")<{
  readonly root: string
  readonly cause: unknown
}> {
  override get message(): string {
    return `Could not read the settings of ${this.root}: ${errorText(this.cause)}`
  }
}

/** A saved configuration that can't be used as it is. */
export class UnusableConfiguration extends Data.TaggedError("UnusableConfiguration")<{ readonly message: string }> {}

const invalidConfiguration = (dir: string, detail: string) =>
  new UnusableConfiguration({
    message: `Invalid LocalBase configuration in ${dir}/local-base.db: ${detail}. Repair the invalid row or run "local-base reset --root ${dir} --yes" to recreate the database.`
  })

/** Whether the root has a database. One that is there but can't be looked at is not a missing one. */
export const hasDatabase = (dir: string) =>
  Effect.try({
    try: () => {
      try {
        statSync(dir + "/local-base.db")
        return true
      } catch (e) {
        if (isObject(e) && e["code"] === "ENOENT") return false
        throw e
      }
    },
    catch: (cause) => new UnreadableSettings({ root: dir, cause })
  })

/** The saved configuration, undefined without a database, and whether a restart is pending. */
export const readSavedConfig = (dir: string, catalog: Catalog | undefined) =>
  Effect.scoped(
    Effect.gen(function* () {
      if (!(yield* hasDatabase(dir))) return { config: undefined, pendingRestart: false }
      const unfinished = yield* unfinishedWrite(dir)
      if (unfinished !== "") return yield* new UnusableConfiguration({ message: unfinished })
      const store = yield* Effect.acquireRelease(Store.openReadOnly(dir + "/local-base.db"), (s) =>
        Effect.ignore(s.close)
      )
      const loaded = yield* Effect.result(store.loadConfig())
      if (Result.isFailure(loaded)) {
        return yield* loaded.failure instanceof Store.NotConfiguredError
          ? invalidConfiguration(dir, "configuration row is missing")
          : Effect.fail(loaded.failure)
      }
      const issues = catalog === undefined ? [] : validateModels(loaded.success, catalog, false)
      if (issues.length > 0) return yield* invalidConfiguration(dir, summary(issues))
      return { config: loaded.success, pendingRestart: yield* store.restartPending() }
    })
  )
