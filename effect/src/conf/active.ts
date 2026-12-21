// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Recording which model is active (internal/conf/active.go).
 */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { withOperation } from "../lease/lease.ts"
import { cloneConfig, type Config, loadConfig, saveConfig } from "../store/config.ts"

/**
 * The configuration a running gateway uses. It can differ from the saved one, by the environment and
 * the serve flags.
 */
export interface RunningConfig {
  readonly config: () => Config
  readonly setConfig: (c: Config) => void
}

/**
 * Makes a model the active one of its kind. The saved configuration is read under the root's lease,
 * so that activations don't overwrite each other, or a token or setting saved since the gateway
 * started. Only the one value changes: the running configuration's overrides are not saved, and the
 * saved one's other values are not replaced by what this process remembers.
 */
export const recordActive = Effect.fn("conf.recordActive")(function* (
  rootDir: string,
  sql: SqlClient.SqlClient,
  running: RunningConfig,
  kind: string,
  modelId: string
) {
  if (running.config().active[kind] === modelId) return
  yield* withOperation(
    rootDir,
    "update runtime configuration",
    Effect.gen(function* () {
      const saved = cloneConfig(
        yield* loadConfig(sql).pipe(
          Effect.catchTag("NotConfiguredError", () => Effect.succeed(cloneConfig(running.config())))
        )
      )
      saved.active[kind] = modelId
      yield* saveConfig(sql, saved)
      const next = cloneConfig(running.config())
      next.active[kind] = modelId
      next.hfToken = saved.hfToken
      running.setConfig(next)
    })
  )
})
