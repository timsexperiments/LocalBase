// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The admin routes for keys and access: /_localbase/api-keys, /_localbase/access-management and
 * /_localbase/hf-token. Each decodes the request, calls an operation and answers; none fails.
 */
import { Effect, Semaphore } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { authenticated, can, type Principal } from "../../../auth/auth.ts"
import { POLICY_LOCKOUT_MESSAGE } from "../../../auth/policy.ts"
import type { Config } from "../../../store/config.ts"
import * as ApiError from "../../httpx/errors.ts"
import {
  managementError,
  managementErrorMessage,
  managementFailureResponse,
  noStore,
  onlyFields,
  readManagement,
  strictDecode
} from "../../httpx/management.ts"
import { bare } from "../respond.ts"
import {
  type AccessRequest,
  changeAccess,
  readAccess,
  testAccessPolicy,
  testEmailDelivery
} from "../../../auth/accessChange.ts"
import { changeKey, type KeyCommand, listKeys } from "../../../auth/apiKeys.ts"
import { validScopes } from "../../../auth/keys.ts"
import type { AdminContext, Done } from "../../../auth/operation.ts"
import { byteLen } from "../../../auth/web.ts"
import { trimWhitespace } from "../../../obs/otlpconfig.ts"
import type { Refused, Unavailable } from "../../../shared/refusal.ts"
import { hfToken, type HFOptions } from "./hf.ts"
import { parseAccessRequest } from "./request.ts"

type Request = HttpServerRequest.HttpServerRequest
type Response = HttpServerResponse.HttpServerResponse

/** The running LLM manager's configuration, which downloads read the Hugging Face token from. */
export interface LLMConfig {
  config(): Config
  setConfig(cfg: Config): void
}

export interface Options extends HFOptions {
  /** Told a new Hugging Face token, for its downloads; undefined when there is none. */
  readonly llm?: LLMConfig | undefined
  readonly browser?: AdminContext["browser"]
  /** Who a request is from. */
  readonly caller: Effect.Effect<Principal, never, Request>
}

const FIELDS = {
  create: ["name", "expiresDays", "scopes"],
  rotate: ["keyId"],
  revoke: ["keyId"],
  "set-scopes": ["keyId", "scopes"]
} as const

const id = (v: unknown): string | undefined => (typeof v === "string" && v !== "" && byteLen(v) <= 128 ? v : undefined)

/** A request body as a command, or undefined when it is not one. */
export const decodeKeyCommand = (body: string): KeyCommand | undefined => {
  const fields = strictDecode(body, {
    action: "string",
    name: "string",
    expiresDays: "any",
    scopes: "strings",
    keyId: "string"
  })
  if (fields === undefined) return undefined
  const action = fields["action"]
  if (typeof action !== "string" || !Object.hasOwn(FIELDS, action)) return undefined
  if (!onlyFields(body, ...FIELDS[action as keyof typeof FIELDS])) return undefined
  const asked = fields["scopes"]
  const scopes = Array.isArray(asked) ? validScopes(asked as Array<string>) : undefined
  const keyId = id(fields["keyId"])
  switch (action) {
    case "create": {
      const name = id(fields["name"])
      const days = fields["expiresDays"] ?? 0
      const validDays =
        fields["expiresDays"] === undefined ||
        (typeof days === "number" && Number.isInteger(days) && days >= 1 && days <= 3650)
      if (name === undefined || trimWhitespace(name) === "" || scopes === undefined || !validDays) return undefined
      return { action, name, scopes, days: days as number }
    }
    case "set-scopes":
      return keyId === undefined || scopes === undefined ? undefined : { action, keyId, scopes }
    default:
      return keyId === undefined ? undefined : { action: action as "rotate" | "revoke", keyId }
  }
}

/** The answer to an unauthenticated management call: the 503 of a failed lookup, or 401. */
const notSignedIn = Effect.map(ApiError.lookupFailure, (e) =>
  e === undefined ? managementError(401, "invalid_api_key") : ApiError.toResponse(e)
)

const methodNotAllowed = () => bare(405, { allow: "GET, POST" })
const forbidden = () => managementError(403, "insufficient_permissions")

/** Runs an operation and answers with what it did or why it did not. */
const respond = <R>(operation: Effect.Effect<Done, Refused | Unavailable, R>): Effect.Effect<Response, never, R> =>
  operation.pipe(
    Effect.map((d) => noStore(d.status, d.body)),
    Effect.catchTags({
      Refused: (r) =>
        Effect.succeed(
          r.explanation === undefined
            ? managementError(r.status, r.code)
            : managementErrorMessage(r.status, r.code, r.explanation)
        ),
      Unavailable: (u) => Effect.succeed(ApiError.toResponse(ApiError.serviceUnavailable(u.service)))
    })
  )

/** The key and access APIs, and the Hugging Face token, for one gateway. */
export class Handler {
  /** Runs after a change's checks, before its write (tests only). */
  beforeAdminWrite: Effect.Effect<void> | undefined = undefined
  private readonly context: AdminContext

  constructor(readonly opts: Options) {
    this.context = {
      store: opts.store,
      rootDir: opts.rootDir,
      browser: opts.browser,
      lock: Semaphore.makeUnsafe(1),
      beforeWrite: Effect.suspend(() => this.beforeAdminWrite ?? Effect.void)
    }
  }

  /** GET lists the keys (keys:read), POST changes one (keys:manage). */
  readonly apiKeys: Effect.Effect<Response, never, Request> = Effect.gen({ self: this }, function* () {
    const p = yield* this.opts.caller
    if (!authenticated(p)) return yield* notSignedIn
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.method === "GET") return can(p, "keys:read") ? yield* respond(listKeys(this.context)) : forbidden()
    if (request.method !== "POST") return methodNotAllowed()
    if (!can(p, "keys:manage")) return forbidden()
    const read = yield* Effect.result(readManagement)
    if (read._tag === "Failure") return managementFailureResponse(read.failure)
    const command = decodeKeyCommand(read.success)
    if (command === undefined) return managementError(400, "validation_failed")
    return yield* respond(changeKey(this.context, p, command))
  })

  /** GET reads the access state (access:read); POST changes it (access:manage) or tests a policy (access:read). */
  readonly accessManagement: Effect.Effect<Response, never, Request> = Effect.gen({ self: this }, function* () {
    const p = yield* this.opts.caller
    if (!authenticated(p)) return yield* notSignedIn
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.method === "GET") {
      return can(p, "access:read") ? yield* respond(readAccess(this.context)) : forbidden()
    }
    if (request.method !== "POST") return methodNotAllowed()
    if (!can(p, "access:read") && !can(p, "access:manage")) return forbidden()
    const read = yield* Effect.result(readManagement)
    if (read._tag === "Failure") return managementFailureResponse(read.failure)
    const parsed = parseAccessRequest(read.success)
    if (!parsed.ok) {
      // The one refusal the admin UI must explain.
      return parsed.lockedOut
        ? noStore(400, { error: { code: "validation_failed", message: POLICY_LOCKOUT_MESSAGE } })
        : managementError(400, "validation_failed")
    }
    const req = parsed.request
    if (!can(p, req.action === "test-policy" ? "access:read" : "access:manage")) return forbidden()
    return yield* respond(this.accessOperation(p, req))
  })

  private accessOperation(p: Principal, req: AccessRequest) {
    if (req.action === "test-policy") return testAccessPolicy(this.context, req.identity!)
    if (req.action === "test-email-delivery") return testEmailDelivery(this.context, req.to)
    return changeAccess(this.context, p, req)
  }

  /** GET reads where the token comes from; POST saves, clears or checks it (models:manage). */
  readonly hfToken: Effect.Effect<Response, never, Request> = Effect.suspend(() => hfToken(this.opts))
}
