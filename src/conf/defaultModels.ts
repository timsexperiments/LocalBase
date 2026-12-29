// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The ordered default chat models: one id becomes the active LLM alone, more are tried in order. */
import { Effect, Result } from "effect"
import type { Catalog } from "../catalog/catalog.ts"
import { isDecision, isEmbedding } from "../catalog/spec.ts"
import type { Actor, ChangeLog } from "../shared/changeLog.ts"
import { invalid, Refused, refused, Unavailable } from "../shared/refusal.ts"
import type { Config } from "../store/config.ts"
import type { SecretDatabase } from "../store/secrets.ts"
import { updateConfig } from "./active.ts"

export const INVALID_DEFAULT_LIST = 'Send {"models": [...]} with one to eight chat model IDs, first choice first.'

export interface DefaultModelsContext {
  readonly rootDir: string
  readonly db: SecretDatabase
  readonly catalog: Catalog
  /** Hands the saved configuration to the runtimes. */
  readonly publish: (saved: Config) => Effect.Effect<void>
  readonly changes: ChangeLog
}

const refuse = (message: string) => Result.fail(refused(400, "invalid_request", message))

const select = (catalog: Catalog, models: ReadonlyArray<string>) => (c: Config) => {
  const seen = new Set<string>()
  for (const id of models) {
    const spec = catalog.byId(id)
    if (!(c.selected["llm"] ?? []).includes(id)) return refuse(`${id} is not an enabled chat model.`)
    if (spec !== undefined && (isDecision(spec) || isEmbedding(spec))) return refuse(`${id} is not a chat model.`)
    if (seen.has(id)) return refuse("Each model can appear once.")
    seen.add(id)
  }
  c.defaultLlms = undefined
  if (models.length === 1) c.active["llm"] = models[0]!
  else c.defaultLlms = [...models]
  return Result.succeed(undefined)
}

export const setDefaultChatModels = Effect.fnUntraced(function* (
  ctx: DefaultModelsContext,
  models: ReadonlyArray<string>,
  actor: Actor
) {
  if (models.length === 0 || models.length > 8) return yield* invalid(INVALID_DEFAULT_LIST)
  yield* updateConfig(ctx.rootDir, ctx.db, select(ctx.catalog, models), ctx.publish).pipe(
    Effect.catch((e) => {
      if (e instanceof Refused) return Effect.fail<Refused | Unavailable>(e)
      return Effect.logError("Default chat models update failed.").pipe(
        Effect.annotateLogs({ event: "models.default-update-failed", error: e.message }),
        Effect.andThen(Effect.fail(new Unavailable({ service: "Model management" })))
      )
    })
  )
  yield* ctx.changes.changed("default-models", actor, { action: "set", targetKind: "model", targetId: models[0]! })
}, Effect.uninterruptible)
