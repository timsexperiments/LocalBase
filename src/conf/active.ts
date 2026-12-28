// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Changing the saved configuration of a root. */
import { Effect, Result } from "effect"
import type { SqlClient } from "effect/sql"
import { mkdirSync } from "node:fs"
import { withOperation } from "../lease/lease.ts"
import type { Root } from "../root/root.ts"
import { cloneConfig, type Config, KINDS, loadConfig, saveConfig } from "../store/config.ts"
import type { SettingValue, Store } from "../store/store.ts"
import { FileSystemError } from "../safefile/safefile.ts"
import { InvalidError, validateRow } from "./conf.ts"

/**
 * The configuration a running gateway uses. It can differ from the saved one, by the environment and
 * the serve flags.
 */
export interface RunningConfig {
  readonly config: () => Config
  readonly setConfig: (c: Config) => void
}

/**
 * Applies `change` to the saved configuration, checks the row, saves it, and hands what was saved to
 * `publish`, for a caller that holds the root's lease. `unsaved` is what to start from on a root with no
 * configuration yet.
 */
export const updateConfigLeased = Effect.fnUntraced(function* <E>(
  sql: SqlClient.SqlClient,
  change: (saved: Config) => Result.Result<void, E>,
  publish: (saved: Config) => Effect.Effect<void>,
  unsaved?: () => Config
) {
  const load = loadConfig(sql)
  const saved = cloneConfig(
    yield* unsaved === undefined
      ? load
      : load.pipe(Effect.catchTag("NotConfiguredError", () => Effect.succeed(unsaved())))
  )
  const changed = change(saved)
  if (Result.isFailure(changed)) return yield* Effect.fail(changed.failure)
  const issues = validateRow(saved)
  if (issues.length > 0) return yield* new InvalidError({ root: saved.root, issues })
  yield* Effect.uninterruptible(Effect.andThen(saveConfig(sql, saved), publish(saved)))
})

/** The same, taking the root's lease: reading under it keeps one writer from undoing another's change. */
export const updateConfig = <E>(
  rootDir: string,
  sql: SqlClient.SqlClient,
  change: (saved: Config) => Result.Result<void, E>,
  publish: (saved: Config) => Effect.Effect<void>,
  unsaved?: () => Config
) => withOperation(rootDir, "update runtime configuration", updateConfigLeased(sql, change, publish, unsaved))

/**
 * Makes a model the active one of its kind. Only that value and the saved token reach the running
 * configuration: its overrides are not saved, and nothing else is replaced under it.
 */
export const recordActive = Effect.fnUntraced(function* (
  rootDir: string,
  sql: SqlClient.SqlClient,
  running: RunningConfig,
  kind: string,
  modelId: string
) {
  if (running.config().active[kind] === modelId) return
  yield* updateConfig(
    rootDir,
    sql,
    (saved) => {
      saved.active[kind] = modelId
      return Result.succeed(undefined)
    },
    (saved) =>
      Effect.sync(() => {
        const next = cloneConfig(running.config())
        next.active[kind] = modelId
        next.hfToken = saved.hfToken
        running.setConfig(next)
      }),
    () => running.config()
  )
})

/**
 * Writes a checked configuration and makes its model directories. Marking also records a pending restart
 * when the listener or memory policy changed, and writes `settings` in the same transaction.
 */
export const writeConfig = Effect.fnUntraced(function* (
  root: Root,
  store: Store,
  config: Config,
  marking: boolean,
  settings: ReadonlyArray<SettingValue> = []
) {
  for (const kind of KINDS) {
    yield* Effect.try({
      try: () => mkdirSync(root.modelsDir(kind), { recursive: true, mode: 0o700 }),
      catch: (cause) => FileSystemError.from(root.modelsDir(kind), cause)
    })
  }
  yield* marking ? store.saveConfigMarking(config, ...settings) : store.saveConfig(config)
})
