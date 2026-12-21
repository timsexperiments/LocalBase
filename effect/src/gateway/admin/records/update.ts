// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * /_localbase/update (internal/gateway/admin/records/update.go): the optional daily check for a newer
 * version (DESIGN §33.1). Reading says what is stored and asks nobody. This route never installs
 * anything: an upgrade restarts the gateway serving it, and it belongs on the computer.
 */
import { Effect } from "effect"
import { HttpServerRequest } from "effect/http"
import { authenticated, can } from "../../../auth/auth.ts"
import type { State } from "../../../upgrade/check.ts"
import { canChange } from "../../../usage/usage.ts"
import * as ApiError from "../../httpx/errors.ts"
import { utf8Text } from "../../httpx/gojson.ts"
import { readBounded } from "../../httpx/json.ts"
import { strictDecode } from "../../httpx/management.ts"
import { fail } from "../respond.ts"
import type { Options, Request, Response } from "./options.ts"
import { changeActor } from "./usage.ts"

const NO_STORE = { "cache-control": "no-store" }

/** The state as encoding/json writes upgrade.State. */
export const stateValue = (s: State) => ({
  object: s.object,
  enabled: s.enabled,
  current: s.current,
  latest: s.latest ?? null,
  url: s.url ?? null,
  checkedAt: s.checkedAt ?? null,
  updateAvailable: s.updateAvailable
})

const errorText = (e: unknown): string =>
  typeof e === "object" && e !== null && "message" in e && typeof e.message === "string" ? e.message : String(e)

const change = (o: Options): Effect.Effect<Response, never, Request> =>
  Effect.gen(function* () {
    const actor = yield* changeActor(o, (p) => canChange((perm) => can(p, perm)))
    if (!("kind" in actor)) return actor
    const updates = o.updates
    if (updates === undefined) return fail(ApiError.notConfigured("Update check"), NO_STORE)
    const body = yield* Effect.result(readBounded(4096))
    if (body._tag === "Failure") return fail(ApiError.badRequest("Invalid update request."), NO_STORE)
    if (body.success.length > 4096) return fail(ApiError.payloadTooLarge(), NO_STORE)
    const fields = strictDecode(utf8Text(body.success), { action: "string", enabled: "bool" })
    const enabled = fields?.["enabled"]
    if (fields === undefined || fields["action"] !== "set-check" || typeof enabled !== "boolean") {
      return fail(ApiError.badRequest(`Expected {"action":"set-check","enabled":true or false}.`), NO_STORE)
    }
    const set = yield* Effect.result(updates.setEnabled(enabled))
    if (set._tag === "Failure") {
      yield* Effect.logError("Could not change the update check.").pipe(
        Effect.annotateLogs({ event: "update.change-failed", error: errorText(set.failure) })
      )
      return fail(ApiError.serviceUnavailable("Update check"), NO_STORE)
    }
    yield* Effect.logInfo("Administration change.").pipe(
      Effect.annotateLogs({
        event: "audit.update-changed",
        action: "set-check",
        enabled,
        actor_kind: actor.kind,
        actor_id: actor.id
      })
    )
    return ApiError.json(200, stateValue(yield* updates.read), NO_STORE)
  })

/** updateAPI serves /_localbase/update. */
export const updateAPI = (o: Options): Effect.Effect<Response, never, Request> =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    switch (request.method) {
      case "GET": {
        const p = yield* o.caller
        if (!authenticated(p)) return fail(yield* ApiError.unauthorizedHere, NO_STORE)
        if (!can(p, "models:read")) return fail(yield* ApiError.forbiddenHere, NO_STORE)
        if (o.updates === undefined) return fail(ApiError.notConfigured("Update check"), NO_STORE)
        return ApiError.json(200, stateValue(yield* o.updates.read), NO_STORE)
      }
      case "POST":
        return yield* change(o)
    }
    // Checked here, not by the route table's gate: the 405 carries this handler's Cache-Control.
    return fail(ApiError.methodNotAllowed("GET, POST"), NO_STORE)
  })
