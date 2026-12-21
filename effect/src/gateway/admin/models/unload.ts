// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * POST /_localbase/models/{id}/unload (unload.go, models:manage, DESIGN §23): drain the loaded model
 * like an eviction, then stop it and release its reservation. ?wait=false refuses at once while
 * requests (detached runs included) are in flight.
 */
import { Effect, Result } from "effect"
import { HttpServerRequest, type HttpServerResponse } from "effect/http"
import { can } from "../../../auth/auth.ts"
import { BusyError, NotLoadedError, type RuntimeFailure } from "../../../runtime/errors.ts"
import * as ApiError from "../../httpx/errors.ts"
import type { Handler } from "./handler.ts"
import { Reply } from "./json.ts"

/** How long an unload waits for in-flight requests, unless Options.unloadWaitMs gives another bound. */
export const UNLOAD_WAIT_MS = 30_000

type Unload = (id: string, waitMs: number) => Effect.Effect<number, RuntimeFailure>

/** loadedRuntime: the runtime that has id loaded now, and its unload. */
export const loadedRuntime = (
  h: Handler,
  id: string
): { readonly name: string; readonly unload: Unload } | undefined => {
  if (h.llm.running().modelId === id) return { name: "llm", unload: (m, w) => h.llm.unload(m, w) }
  const r = h.opts.runtimes
  for (const [name, s] of [
    ["stt", r.stt],
    ["tts", r.tts],
    ["image", r.image],
    ["video", r.video]
  ] as const) {
    if (s !== undefined && s.running() === id) return { name, unload: (m, w) => s.unload(m, w) }
  }
  return undefined
}

export const unloadAPI = (
  h: Handler,
  id: string
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest> =>
  Effect.gen(function* () {
    const r = yield* HttpServerRequest.HttpServerRequest
    const reply = new Reply()
    if (r.method !== "POST") {
      // Checked here, not by the route table's gate: the method allowed depends on the path below the route.
      return reply.error(ApiError.methodNotAllowed("POST"))
    }
    if (!can(yield* h.caller, "models:manage")) return reply.error(yield* ApiError.forbiddenHere)
    let wait = h.opts.unloadWaitMs !== undefined && h.opts.unloadWaitMs > 0 ? h.opts.unloadWaitMs : UNLOAD_WAIT_MS
    switch (new URL(r.url, "http://localhost").searchParams.get("wait") ?? "") {
      case "":
      case "true":
        break
      case "false":
        wait = 0
        break
      default:
        return reply.error(ApiError.badRequest("wait must be true or false.", "wait"))
    }
    const notLoaded = () =>
      reply.fail(404, "invalid_request_error", "model_not_loaded", `Model '${id}' is not loaded.`, "model")
    const loaded = loadedRuntime(h, id)
    if (loaded === undefined) {
      if (h.opts.catalog.byId(id) === undefined) {
        const t = h.opts.importedTask === undefined ? Result.succeed("") : yield* Effect.result(h.opts.importedTask(id))
        if (Result.isFailure(t)) return reply.error(ApiError.serviceUnavailable("LLM"))
        if (t.success === "") return reply.error(ApiError.modelNotFound(id))
      }
      return notLoaded()
    }
    const started = Date.now()
    const freed = yield* Effect.result(loaded.unload(id, wait))
    if (Result.isSuccess(freed)) {
      return reply.json(200, {
        drainedMs: Date.now() - started,
        id,
        memoryFreedBytes: freed.success,
        object: "localbase.model.unload",
        runtime: loaded.name,
        unloaded: true
      })
    }
    const err = freed.failure
    if (err instanceof NotLoadedError) return notLoaded()
    if (err instanceof BusyError) {
      let msg = `Model '${id}' is busy: ${err.inFlight} request(s) in flight.`
      msg +=
        wait > 0
          ? ` It did not finish within ${Math.trunc(wait / 1000)} s; try again, or stop its generations first.`
          : " Try again when they finish, or unload with waiting."
      return reply.json(409, {
        error: { code: "model_busy", in_flight: err.inFlight, message: msg, param: null, type: "invalid_request_error" }
      })
    }
    return reply.error(ApiError.serviceUnavailable("Model unload"))
  })
