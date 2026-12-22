// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Adding a model found on the Hugging Face hub to the catalog, and installing one the catalog feed has a
 * recipe for.
 */
import { Data, Effect, Result } from "effect"
import type { Catalog } from "../catalog/catalog.ts"
import { loadRoot } from "../catalog/feed.ts"
import { removeUserEntry } from "../catalog/user.ts"
import type { Client } from "../hub/client.ts"
import { addHubEntry, resolveHubEntry, type Resolved } from "../hub/discovery.ts"
import type { Actor } from "../shared/changeLog.ts"
import { refused } from "../shared/refusal.ts"
import type { Config } from "../store/config.ts"
import { quoted } from "../termsafe/termsafe.ts"
import { type ModelManagement, operationJson } from "./management.ts"

/** Starts an install and reports its operation, or a failed one with the reason. */
const tryInstall = (models: ModelManagement, modelId: string) =>
  models.begin(modelId).pipe(
    Effect.map(operationJson),
    Effect.catch((e) => Effect.succeed({ action: "install", detail: e.message, state: "failed" }))
  )

const audit = (models: ModelManagement, action: string, modelId: string, actor: Actor) =>
  models.opts.changes.changed("discovery", actor, { action, targetKind: "model", targetId: modelId })

/** Writes a resolved entry, which the catalog has from then on. */
export const addToCatalog = (rootDir: string, catalog: Catalog, resolved: Resolved) =>
  Effect.gen(function* () {
    const added = yield* addHubEntry(rootDir, resolved)
    const next = yield* Effect.result(loadRoot(rootDir))
    if (Result.isSuccess(next)) catalog.replace(next.success)
    return added
  })

/** The entry can't be removed. */
export class EntryNotRemovableError extends Data.TaggedError("EntryNotRemovableError")<{ readonly message: string }> {}

/**
 * Removes a model's user entry; its files stay. restoredTier is the tier of the entry the catalog falls
 * back to, null when it has none.
 */
export const removeFromCatalog = (rootDir: string, catalog: Catalog, config: Config, id: string) =>
  Effect.gen(function* () {
    const refuse = (message: string) => new EntryNotRemovableError({ message })
    const spec = catalog.byId(id)
    const selected = Object.values(config.selected).some((ids) => ids.includes(id))
    // The configuration would name a model the catalog no longer has.
    if (selected && spec?.origin === "user") {
      return yield* refuse(
        `${quoted(id)} is selected. Deselect it first with \`local-base configure\`, then remove the entry.`
      )
    }
    const path = yield* removeUserEntry(rootDir, catalog, id)
    if (path === "") {
      return yield* refuse(
        spec === undefined
          ? `No user catalog entry named ${quoted(id)}.`
          : `${quoted(id)} is a ${spec.origin} catalog model with no user file; there is nothing to remove.`
      )
    }
    const next = yield* loadRoot(rootDir)
    return { path, restoredTier: next.byId(id)?.tier ?? null, selected }
  })

/** Adds a repository's model to this root's catalog, and installs it when asked to. */
export const addModel = Effect.fn("library.addModel")(function* (
  models: ModelManagement,
  client: Client,
  request: { readonly repo: string; readonly selector: string; readonly modelId: string; readonly install: boolean },
  actor: Actor
) {
  const { catalog, root } = models.opts
  const resolved = yield* resolveHubEntry(client, catalog, request.repo, request.selector, request.modelId)
  const added = yield* addToCatalog(root.dir, catalog, resolved)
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
