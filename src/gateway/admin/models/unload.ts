// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * POST /_localbase/models/{id}/unload (models:manage): drain the loaded model like an eviction, then stop it
 * and release its reservation. ?wait=false refuses at once while requests (detached runs included) are in flight.
 */
import { Effect, Result } from "effect"
import { HttpServerRequest, type HttpServerResponse } from "effect/http"
import { can } from "../../../auth/auth.ts"
import { NotFoundError } from "../../../library/library.ts"
import { unloadModel } from "../../../library/unload.ts"
import { BusyError } from "../../../runtime/errors.ts"
import { Refused } from "../../../shared/refusal.ts"
import * as ApiError from "../../httpx/errors.ts"
import type { Handler } from "./handler.ts"
import { Reply } from "./reply.ts"

/** How long an unload waits for in-flight requests, unless Options.unloadWaitMs gives another bound. */
export const UNLOAD_WAIT_MS = 30_000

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
    const result = yield* Effect.result(unloadModel(h.management, h.opts.importedTask, id, wait, yield* h.actor))
    if (Result.isSuccess(result)) {
      const { drainedMs, freed, runtime } = result.success
      return reply.json(200, {
        drainedMs,
        id,
        memoryFreedBytes: freed,
        object: "localbase.model.unload",
        runtime,
        unloaded: true
      })
    }
    const err = result.failure
    if (err instanceof NotFoundError) return reply.error(ApiError.modelNotFound(id))
    if (err instanceof Refused) return reply.refused(err)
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
    return reply.error(ApiError.serviceUnavailable(err.service))
  })
