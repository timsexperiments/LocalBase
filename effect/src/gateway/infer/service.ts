// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The inference routes' {@link Handler} as a service, built from the gateway's settings, catalog,
 * store and LLM manager (Go's server.go inferOptions).
 */
import { Context, Effect, Layer, Option } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { totalmem } from "node:os"
import { CatalogService } from "../../catalog/service.ts"
import { GatewayConfig } from "../../conf/GatewayConfig.ts"
import { probeAccelerators } from "../../backends/host.ts"
import * as Library from "../../library/library.ts"
import { GIB } from "../../memory/estimate.ts"
import { importTask } from "../../models/model.ts"
import { Root } from "../../root/root.ts"
import { LlmManager } from "../../runtime/LlmManager.ts"
import type { ReadError } from "../../store/errors.ts"
import { sqliteMessage } from "../../store/sqlite.ts"
import * as Store from "../../store/store.ts"
import { type Handler as InferHandler, Handler, type LLMRuntime } from "./handler.ts"

/**
 * reportReads: says a listing is missing something without changing what a client parses, a
 * header and an error event naming each step (internal/gateway/readreports.go).
 */
export const reportReads = (problems: ReadonlyArray<ReadError>): Effect.Effect<Record<string, string>> =>
  Effect.gen(function* () {
    const kinds: Array<string> = []
    for (const p of problems) {
      if (!kinds.includes(p.kind)) kinds.push(p.kind)
      yield* Effect.logError("A listing is missing something it couldn't read.").pipe(
        Effect.annotateLogs({ event: "models.read-failed", step: p.step, error: sqliteMessage(p.cause) })
      )
    }
    return kinds.length > 0 ? { "x-localbase-warning": kinds.join(", ") } : {}
  })

export class Inference extends Context.Service<Inference, InferHandler>()("localbase/gateway/infer/Handler") {
  /**
   * The handler over the gateway's LLM manager. The media runtimes (stt, tts, image, video), the
   * video job manager, the voice store and the model library are not built by the Effect gateway
   * yet: their routes answer 501 route_disabled, as Go does for a runtime that isn't configured.
   */
  static readonly layer = Layer.effect(
    Inference,
    Effect.gen(function* () {
      const settings = yield* GatewayConfig
      const catalog = yield* CatalogService
      const m = yield* LlmManager
      const store = yield* Effect.serviceOption(Store.Service)
      // LLM.resolve may ask the model gate, which spawns probes: it runs with the gateway's spawner.
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const llm: LLMRuntime = {
        config: () => m.config(),
        running: () => m.running(),
        plan: (id) => m.plan(id),
        resolve: (model) => Effect.provideService(m.resolve(model), ChildProcessSpawner.ChildProcessSpawner, spawner),
        acquire: (id) => m.acquire(id)
      }
      const root = new Root(settings.paths.root)
      // The model library (imports and backend choices), as gatewayrun opens it next to the store.
      const library =
        store._tag === "Some"
          ? yield* Effect.provideService(
              Effect.flatMap(probeAccelerators(), (accs) => Library.open(root, store.value, catalog, accs)),
              ChildProcessSpawner.ChildProcessSpawner,
              spawner
            )
          : undefined
      return new Handler({
        store: Option.getOrUndefined(store),
        modelsDir: (kind) => root.modelsDir(kind),
        catalog,
        // Whole GiB, rounded, as gatewayrun works it out (Go's MemoryGB is an int).
        memoryGB: Math.floor(totalmem() / GIB + 0.5),
        runtimes: { llm },
        otel: settings.otel.enabled,
        noAuth: !settings.auth.enabled,
        library,
        // server.go importedTask: "" without a library or for an id that isn't an import.
        importedTask: (id) =>
          library === undefined
            ? Effect.succeed("")
            : Effect.map(library.importedById(id), (e) => (e === undefined ? "" : importTask(e.model))),
        reportReads
      })
    })
  )
}
