// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * /_localbase/model-management: GET (models:read) lists the catalog with install state; POST
 * (models:manage) runs an action. The command line on this machine, with the instance token, may cancel an
 * install, and nothing else.
 */
import { Effect } from "effect"
import { HttpServerRequest, type HttpServerResponse } from "effect/http"
import { authenticated, can } from "../../../auth/auth.ts"
import * as ApiError from "../../httpx/errors.ts"
import { utf8Text } from "../../httpx/encode.ts"
import { readBounded } from "../../httpx/json.ts"
import { validJSON } from "../../httpx/management.ts"
import { utf16Length } from "../../httpx/timing.ts"
import { storageJson } from "../../../library/files.ts"
import { operationJson } from "../../../library/management.ts"
import { Refused } from "../../../shared/refusal.ts"
import type { Handler } from "./handler.ts"
import { Reply } from "./json.ts"

const ACTIONS = ["install", "uninstall", "enable", "disable", "activate", "cancel"] as const
type Action = (typeof ACTIONS)[number]
const isAction = (v: string): v is Action => (ACTIONS as ReadonlyArray<string>).includes(v)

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
    const invalid = () => reply.error(ApiError.badRequest("Invalid model management payload."))
    if (body === undefined) return invalid()
    const text = utf8Text(body)
    if (!validJSON(text)) return invalid()
    const raw: unknown = JSON.parse(text)
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return invalid()
    const fields = raw as Record<string, unknown> // a decoded JSON object
    const modelId = typeof fields["modelId"] === "string" ? fields["modelId"] : ""
    const action = typeof fields["action"] === "string" ? fields["action"] : ""
    const valid = Object.keys(fields).length === 2 && [...modelId].length >= 1 && utf16Length(modelId) <= 200
    if (!valid || !isAction(action)) return invalid()
    if (action !== "cancel" && !can(p, "models:manage")) return reply.error(yield* ApiError.forbiddenHere)
    const result = yield* Effect.result(h.management[action](modelId, yield* h.actor))
    if (result._tag === "Failure") {
      const e = result.failure
      if (!(e instanceof Refused)) {
        yield* Effect.logError("Model management failed.").pipe(
          Effect.annotateLogs({ event: "models.management-failed", error: e.message })
        )
        return reply.error(ApiError.serviceUnavailable("Model management"))
      }
      return reply.refused(e)
    }
    const op = result.success
    return reply.json(op.state === "running" ? 202 : 200, operationJson(op))
  })
