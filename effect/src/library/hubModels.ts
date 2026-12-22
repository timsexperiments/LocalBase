// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Adding a model found on the Hugging Face hub to the catalog, and installing one the catalog feed has a
 * recipe for.
 */
import { Effect, Result } from "effect"
import { loadRoot } from "../catalog/feed.ts"
import type { Client } from "../hub/client.ts"
import { addFromHub } from "../hub/discovery.ts"
import type { Actor } from "../shared/changeLog.ts"
import { refused } from "../shared/refusal.ts"
import { type ModelManagement, operationJson } from "./management.ts"

/** Starts an install and reports its operation, or a failed one with the reason. */
const tryInstall = (models: ModelManagement, modelId: string) =>
  models.begin(modelId).pipe(
    Effect.map(operationJson),
    Effect.catch((e) => Effect.succeed({ action: "install", detail: e.message, state: "failed" }))
  )

const audit = (models: ModelManagement, action: string, modelId: string, actor: Actor) =>
  models.opts.changes.changed("discovery", actor, { action, targetKind: "model", targetId: modelId })

/** Adds a repository's model to this root's catalog, and installs it when asked to. */
export const addModel = Effect.fn("library.addModel")(function* (
  models: ModelManagement,
  client: Client,
  request: { readonly repo: string; readonly selector: string; readonly modelId: string; readonly install: boolean },
  actor: Actor
) {
  const catalog = models.opts.catalog
  const added = yield* addFromHub(client, catalog, request.repo, request.selector, request.modelId)
  // The runtimes see the new entry: the catalog is reloaded in place.
  const next = yield* Effect.result(loadRoot(models.opts.root.dir))
  if (Result.isSuccess(next)) catalog.replace(next.success)
  const operation = request.install ? yield* tryInstall(models, added.model.modelId) : null
  yield* audit(models, "add", added.model.modelId, actor)
  return { added, operation }
}, Effect.uninterruptible)

/** Installs a model by the recipe the catalog feed publishes for it. */
export const installRecipe = Effect.fn("library.installRecipe")(function* (
  models: ModelManagement,
  modelId: string,
  actor: Actor
) {
  const catalog = models.opts.catalog
  const model = catalog.byId(modelId)
  if (model === undefined) {
    return yield* refused(
      404,
      "model_not_found",
      `"${modelId}" is not in this catalog. Update LocalBase or the catalog feed.`
    )
  }
  if (catalog.recipeAnnotation(modelId) === undefined) {
    return yield* refused(400, "no_recipe", `The catalog feed has no install recipe for "${modelId}".`)
  }
  const operation = yield* tryInstall(models, model.modelId)
  yield* audit(models, "install-recipe", model.modelId, actor)
  return { model, operation }
}, Effect.uninterruptible)
