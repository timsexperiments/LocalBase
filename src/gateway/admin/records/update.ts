// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * /_localbase/update: the optional daily check for a newer version. Reading says what is stored and asks
 * nobody. This route never installs anything: an upgrade restarts the gateway serving it, so it is done
 * on the computer.
 */
import { Effect, Schema } from "effect"
import { HttpServerRequest } from "effect/http"
import { authenticated, can } from "../../../auth/auth.ts"
import type { State } from "../../../upgrade/check.ts"
import { canChange } from "../../../usage/usage.ts"
import * as ApiError from "../../httpx/errors.ts"
import { utf8Text } from "../../httpx/encode.ts"
import { readBounded, bodyReader } from "../../httpx/json.ts"
import { fail } from "../respond.ts"
import type { Options, Request, Response } from "./options.ts"
import type { Actor } from "../../../usage/change.ts"
import { changeActor } from "./usage.ts"
import { errorText } from "../../../shared/errors.ts"
import { text, maybe } from "../../../shared/schema.ts"

const NO_STORE = { "cache-control": "no-store" }

export const stateValue = (s: State) => ({
  object: s.object,
  enabled: s.enabled,
  current: s.current,
  latest: s.latest ?? null,
  url: s.url ?? null,
  checkedAt: s.checkedAt ?? null,
  updateAvailable: s.updateAvailable
})

type Updates = NonNullable<Options["updates"]>

/** Turns the daily update check on or off, and records who did. */
export const setUpdateCheck = Effect.fn("admin.setUpdateCheck")(function* (
  updates: Updates,
  enabled: boolean,
  actor: Actor
) {
  yield* updates.setEnabled(enabled).pipe(
    Effect.tapError((e) =>
      Effect.logError("Could not change the update check.").pipe(
        Effect.annotateLogs({ event: "update.change-failed", error: errorText(e) })
      )
    ),
    Effect.mapError(() => ApiError.serviceUnavailable("Update check"))
  )
  yield* Effect.logInfo("Administration change.").pipe(
    Effect.annotateLogs({
      event: "audit.update-changed",
      action: "set-check",
      enabled,
      actor_kind: actor.kind,
      actor_id: actor.id
    })
  )
  return yield* updates.read
})

const readChange = bodyReader(Schema.Struct({ action: text, enabled: maybe(Schema.Boolean) }))

const change = (o: Options): Effect.Effect<Response, never, Request> =>
  Effect.gen(function* () {
    const actor = yield* changeActor(o, (p) => canChange((perm) => can(p, perm)))
    if (!("kind" in actor)) return actor
    const updates = o.updates
    if (updates === undefined) return fail(ApiError.notConfigured("Update check"), NO_STORE)
    const body = yield* Effect.result(readBounded(4096))
    if (body._tag === "Failure") return fail(ApiError.badRequest("Invalid update request."), NO_STORE)
    if (body.success.length > 4096) return fail(ApiError.payloadTooLarge(), NO_STORE)
    const asked = readChange(utf8Text(body.success))
    if (asked?.action !== "set-check" || asked.enabled === undefined) {
      return fail(ApiError.badRequest(`Expected {"action":"set-check","enabled":true or false}.`), NO_STORE)
    }
    return yield* setUpdateCheck(updates, asked.enabled, actor).pipe(
      Effect.map((state) => ApiError.json(200, stateValue(state), NO_STORE)),
      Effect.catchTag("ApiError", (e) => Effect.succeed(fail(e, NO_STORE)))
    )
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
