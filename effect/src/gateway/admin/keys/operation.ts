// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** How an operation on keys or access says no, and what every one of them is given. */
import { Data, Effect, type Semaphore } from "effect"
import { canonical, type Principal } from "../../../auth/auth.ts"
import { KeyCaller } from "../../../auth/authority.ts"
import type { Browser } from "../../../auth/browser.ts"
import { activeKey } from "../../../auth/guard.ts"
import { AccessError } from "../../../auth/policy.ts"
import type { Store } from "../../../store/handle.ts"
import { apiKeyById } from "../../../store/keys.ts"

/** A refusal with the management API's code and status; message only where the rule explains itself. */
export class Refused extends Data.TaggedError("Refused")<{
  readonly status: number
  readonly code: string
  readonly explanation?: string | undefined
}> {}

/** Something the operation reads or writes failed, so nothing can be said about the request. */
export class Unavailable extends Data.TaggedError("Unavailable")<{ readonly service: string }> {}

export const refused = (status: number, code: string, explanation?: string) =>
  new Refused({ status, code, explanation })

export const invalid = () => refused(400, "validation_failed")

/** The status and body of a change that was made. */
export interface Done {
  readonly status: number
  readonly body: unknown
}

export const done = (body: unknown, status = 200): Done => ({ status, body })

export const orUnavailable =
  (service: string) =>
  <A, E, R>(e: Effect.Effect<A, E, R>): Effect.Effect<A, Unavailable, R> =>
    Effect.mapError(e, () => new Unavailable({ service }))

/** The management error code and status of each domain error code. */
const DOMAIN: Readonly<Record<string, readonly [string, number]>> = {
  "policy-not-configured": ["policy_not_configured", 409],
  "managed-user-not-found": ["managed_user_not_found", 404],
  "managed-user-exists": ["managed_user_exists", 409],
  "role-not-found": ["role_not_found", 400],
  "policy-conflict": ["policy_conflict", 409],
  "policy-revision-conflict": ["policy_revision_conflict", 409],
  "would-lock-out-admins": ["would_lock_out_admins", 409],
  "exceeds-caller-permissions": ["exceeds_caller_permissions", 403],
  "exceeds-caller-expiry": ["exceeds_caller_expiry", 403],
  "issuer-required": ["issuer_required", 400],
  "issuer-unknown": ["issuer_unknown", 400]
}

/** Rules of this gateway: the error carries its own explanation. */
const EXPLAINED = new Set([
  "would-lock-out-admins",
  "exceeds-caller-permissions",
  "exceeds-caller-expiry",
  "issuer-required",
  "issuer-unknown"
])

export const refusedBy = (err: AccessError): Refused => {
  const mapped = DOMAIN[err.code]
  if (mapped === undefined) return invalid()
  const [code, status] = mapped
  return refused(status, code, EXPLAINED.has(err.code) ? err.message : undefined)
}

/** A domain failure as its refusal; any other is a bad request. */
export const asRefusal = (err: unknown): Refused => (err instanceof AccessError ? refusedBy(err) : invalid())

export interface AdminContext {
  readonly store: Store
  /** Holds the access policy and the operation lease. */
  readonly rootDir: string
  /** Browser sign-in (undefined: off). Saving access settings needs a restart, so it doesn't change while running. */
  readonly browser?: Browser | undefined
  /**
   * Held from the checks on a change to keys or access through its write: each check reads state the
   * other changes can alter.
   */
  readonly lock: Semaphore.Semaphore
  /** Runs after those checks, before the write (tests only). */
  readonly beforeWrite: Effect.Effect<void>
}

/**
 * What the caller holds now, with the lock held. A key or a role can change between authenticating a
 * request and acting on it, and the change that wins that race may be the one taking this caller's
 * permissions away.
 */
export const currentCaller = Effect.fn("admin.currentCaller")(function* (
  ctx: AdminContext,
  p: Principal,
  service: string
) {
  const gone = () => refused(401, "invalid_api_key")
  if (p.kind === "api-key") {
    const key = yield* apiKeyById(ctx.store.sql, p.id).pipe(
      Effect.mapError((e) => (e._tag === "KeyNotFoundError" ? gone() : new Unavailable({ service })))
    )
    if (!activeKey(key)) return yield* gone()
    return new KeyCaller(canonical(key.scopes), key)
  }
  const browser = ctx.browser
  if (p.kind === "browser-session" && p.identity !== undefined && browser !== undefined && browser.enabled()) {
    const allowed = yield* browser.authorize(p.identity).pipe(orUnavailable(service))
    return new KeyCaller(allowed.permissions)
  }
  return new KeyCaller(p.permissions)
})
