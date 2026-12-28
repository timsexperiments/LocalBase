// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * /_localbase/model-management: GET (models:read) lists the catalog with install state; POST
 * (models:manage) runs an action. The command line on this machine, with the instance token, may cancel an
 * install and have the gateway take up what it saved under the root, and nothing else.
 */
import { Effect, Schema } from "effect"
import { HttpServerRequest, type HttpServerResponse } from "effect/http"
import { authenticated, can } from "../../../auth/auth.ts"
import * as ApiError from "../../httpx/errors.ts"
import { utf8Text } from "../../httpx/encode.ts"
import { bodyReader, readBounded } from "../../httpx/json.ts"
import { type ManagementFailure, storageJson } from "../../../library/files.ts"
import { NotFoundError } from "../../../library/library.ts"
import { completed, operationJson } from "../../../library/management.ts"
import { removeModel } from "../../../library/remove.ts"
import { Refused, Unavailable } from "../../../shared/refusal.ts"
import type { Handler } from "./handler.ts"
import { Reply } from "./reply.ts"

const ACTIONS = ["install", "uninstall", "enable", "disable", "activate", "cancel"] as const

const readAction = bodyReader(
  Schema.Union([
    Schema.Struct({
      modelId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      action: Schema.Literals(ACTIONS)
    }),
    Schema.Struct({
      modelId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      action: Schema.Literal("remove")
    }),
    Schema.Struct({ action: Schema.Literal("refresh") })
  ])
)

const CLI_ACTIONS: ReadonlyArray<string> = ["cancel", "refresh"]

/** The body's declared length, or -1. */
export const contentLength = (r: HttpServerRequest.HttpServerRequest): number => {
  const v = r.headers["content-length"]
  if (v === undefined || !/^\d+$/.test(v)) return -1
  return Number(v)
}

/** A body read up to max+1 bytes; undefined when it could not be read. */
export const readUpTo = (max: number) =>
  readBounded(max).pipe(
    Effect.map((b): Uint8Array | undefined => b),
    Effect.orElseSucceed(() => undefined)
  )

const failed = Effect.fnUntraced(function* (reply: Reply, e: Refused | ManagementFailure) {
  if (e instanceof Refused) return reply.refused(e)
  yield* Effect.logError("Model management failed.").pipe(
    Effect.annotateLogs({ event: "models.management-failed", error: e.message })
  )
  return reply.error(ApiError.serviceUnavailable("Model management"))
})

const remove = Effect.fnUntraced(function* (h: Handler, reply: Reply, id: string) {
  const removed = yield* Effect.result(removeModel(h.management, h.opts.library, id, yield* h.actor))
  if (removed._tag === "Success") {
    return reply.json(200, { ...operationJson(completed("remove")), freedBytes: removed.success })
  }
  const e = removed.failure
  if (e instanceof NotFoundError) return reply.error(ApiError.modelNotFound(id))
  if (e instanceof Unavailable) return reply.error(ApiError.serviceUnavailable(e.service))
  return yield* failed(reply, e)
})

export const modelManagementAPI = (
  h: Handler
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest> =>
  Effect.gen(function* () {
    const r = yield* HttpServerRequest.HttpServerRequest
    const p = yield* h.caller
    const reply = new Reply()
    const localCli = r.method === "POST" && (h.opts.localCli !== undefined ? yield* h.opts.localCli : false)
    if (!authenticated(p) && !localCli) return reply.error(yield* ApiError.unauthorizedHere)
    reply.set("Cache-Control", "no-store")
    if (r.method === "GET") {
      if (!can(p, "models:read")) return reply.error(yield* ApiError.forbiddenHere)
      const { storage, entries } = h.management.readManagement()
      return reply.json(200, { storage: storageJson(storage), models: entries, canManage: can(p, "models:manage") })
    }
    if (r.method !== "POST") {
      // Checked here, not by the route table's gate: GET is answered above, with its own checks.
      return reply.error(ApiError.methodNotAllowed("GET, POST"))
    }
    if (!can(p, "models:manage") && !localCli) return reply.error(yield* ApiError.forbiddenHere)
    const body = yield* readUpTo(1024)
    if (contentLength(r) > 1024 || (body !== undefined && body.length > 1024)) {
      reply.set("Connection", "close")
      return reply.fail(
        413,
        "invalid_request_error",
        "validation_failed",
        "Model management body exceeds the 1024 byte limit."
      )
    }
    const asked = body === undefined ? undefined : readAction(utf8Text(body))
    if (asked === undefined) return reply.error(ApiError.badRequest("Invalid model management payload."))
    if (!CLI_ACTIONS.includes(asked.action) && !can(p, "models:manage"))
      return reply.error(yield* ApiError.forbiddenHere)
    if (asked.action === "remove") return yield* remove(h, reply, asked.modelId)
    const result = yield* Effect.result(
      asked.action === "refresh" ? h.management.refresh() : h.management[asked.action](asked.modelId, yield* h.actor)
    )
    if (result._tag === "Failure") return yield* failed(reply, result.failure)
    const op = result.success
    return reply.json(op.state === "running" ? 202 : 200, operationJson(op))
  })
