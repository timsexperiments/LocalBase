// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The effective catalog as a service. Its value is the {@link Catalog} itself, which a feed update
 * replaces in place, so every holder sees the new one.
 */
import { Context, Effect, Layer } from "effect"
import { GatewayConfig } from "../conf/GatewayConfig.ts"
import { builtInCatalog, Catalog } from "./catalog.ts"
import { loadRoot } from "./feed.ts"
import { feedScheduler } from "./scheduler.ts"

export class CatalogService extends Context.Service<CatalogService, Catalog>()("localbase/catalog/Catalog") {
  /** The built-in catalog alone (no root): what the chat slice serves until the gateway loads a root. */
  static readonly layer = Layer.sync(CatalogService, builtInCatalog)

  /** A catalog of these models only (tests). */
  static readonly fromCatalog = (cat: Catalog) => Layer.succeed(CatalogService, cat)

  /** A root's effective catalog: built-in, the cached remote feed and catalog.d (Go's LoadRoot). */
  static readonly layerRoot = (rootDir: string) => Layer.effect(CatalogService, loadRoot(rootDir))

  /**
   * The root of the gateway being served ({@link GatewayConfig}), loaded as Go's gateway loads it
   * (LoadRoot). The feed scheduler is the gateway's to start.
   */
  static readonly layerGateway = Layer.effect(
    CatalogService,
    Effect.gen(function* () {
      const config = yield* GatewayConfig
      return yield* loadRoot(config.paths.root).pipe(Effect.orDie)
    })
  )

  /** {@link layerRoot} kept current by the feed scheduler for as long as the layer lives. */
  static readonly layerRootScheduled = (rootDir: string) =>
    Layer.effect(
      CatalogService,
      Effect.gen(function* () {
        const cat = yield* loadRoot(rootDir)
        yield* Effect.forkScoped(feedScheduler(rootDir, cat))
        return cat
      })
    )
}

export { Catalog }
