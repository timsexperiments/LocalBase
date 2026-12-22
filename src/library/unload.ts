// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unloading a loaded model: it drains like an eviction, then stops and releases its reservation. With no
 * wait, it is refused while requests (detached runs included) are in flight.
 */
import { Effect } from "effect"
import { BusyError, NotLoadedError, type RuntimeFailure } from "../runtime/errors.ts"
import type { Actor } from "../shared/changeLog.ts"
import { refused, Unavailable } from "../shared/refusal.ts"
import { NotFoundError } from "./library.ts"
import type { ModelManagement } from "./management.ts"

type Unload = (id: string, waitMs: number) => Effect.Effect<number, RuntimeFailure>

/** The runtime that has id loaded now, and its unload. */
export const loadedRuntime = (
  models: ModelManagement,
  id: string
): { readonly name: string; readonly unload: Unload } | undefined => {
  const { image, llm, stt, tts, video } = models.opts.runtimes
  if (llm.running().modelId === id) return { name: "llm", unload: (m, w) => llm.unload(m, w) }
  for (const [name, s] of Object.entries({ stt, tts, image, video })) {
    if (s !== undefined && s.running() === id) return { name, unload: (m, w) => s.unload(m, w) }
  }
  return undefined
}

/**
 * Unloads id, waiting up to waitMs for its requests. It fails with NotFoundError for a model this gateway
 * doesn't know, and with BusyError while requests are still in flight.
 */
export const unloadModel = Effect.fn("library.unload")(function* (
  models: ModelManagement,
  importedTask: ((id: string) => Effect.Effect<string, unknown>) | undefined,
  id: string,
  waitMs: number,
  actor: Actor
) {
  const notLoaded = () => refused(404, "model_not_loaded", `Model '${id}' is not loaded.`, "model")
  const unavailable = (service: string) => new Unavailable({ service })
  const loaded = loadedRuntime(models, id)
  if (loaded === undefined) {
    if (models.opts.catalog.byId(id) === undefined) {
      const task =
        importedTask === undefined ? "" : yield* importedTask(id).pipe(Effect.mapError(() => unavailable("LLM")))
      if (task === "") return yield* new NotFoundError()
    }
    return yield* notLoaded()
  }
  const started = Date.now()
  const freed = yield* loaded.unload(id, waitMs).pipe(
    Effect.mapError((err) => {
      if (err instanceof NotLoadedError) return notLoaded()
      return err instanceof BusyError ? err : unavailable("Model unload")
    })
  )
  yield* models.opts.changes.changed("unload", actor, { action: "unload", targetKind: "model", targetId: id })
  return { runtime: loaded.name, freed, drainedMs: Date.now() - started }
}, Effect.uninterruptible)
