// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** API keys: what may be listed and changed, and by whom. */
import { Effect } from "effect"
import { orUnavailable, refused, Unavailable } from "../shared/refusal.ts"
import {
  type APIKey,
  apiKeyById,
  createAPIKey,
  listAPIKeys,
  revokeAPIKey,
  rotateAPIKey,
  setAPIKeyScopes
} from "../store/keys.ts"
import { keyIdsOf, keyMakers } from "../store/keyMakers.ts"
import type { SqlClient } from "effect/sql"
import { loadAccess } from "./access.ts"
import { can, type Principal } from "./auth.ts"
import type { KeyCaller } from "./authority.ts"
import { activeKey, loadGuard } from "./guard.ts"
import { makerOf, publicKey } from "./keys.ts"
import type { User } from "./users.ts"
import { type AdminContext, currentCaller, done, refusedBy } from "./operation.ts"

export type KeyCommand =
  | { readonly action: "create"; readonly name: string; readonly scopes: ReadonlyArray<string>; readonly days: number }
  | { readonly action: "rotate" | "revoke"; readonly keyId: string }
  | { readonly action: "set-scopes"; readonly keyId: string; readonly scopes: ReadonlyArray<string> }

const SERVICE = "Key management"

/** Every key, as someone who may or may not see people is shown it. */
export const shownKeys = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, seesPeople: boolean) {
  const makers = yield* keyMakers(sql)
  return (yield* listAPIKeys(sql)).map((k) => publicKey(k, makers.get(k.id), seesPeople))
})

export const listKeys = Effect.fnUntraced(function* (ctx: AdminContext, p: Principal) {
  return done({ keys: yield* shownKeys(ctx.store.sql, can(p, "access:read")).pipe(orUnavailable(SERVICE)) })
})

/**
 * The working keys someone made or rotated, or that were made with one of those: removing a person doesn't end
 * them. unknown counts the working keys that have no record of who made them, which may be theirs too.
 */
export const keysLeftBy = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, user: Pick<User, "id" | "email">) {
  const working = (yield* listAPIKeys(sql)).filter(activeKey)
  const ids = yield* keyIdsOf(sql, user)
  const makers = yield* keyMakers(sql)
  return {
    keys: working.filter((k) => ids.has(k.id)),
    unknown: working.filter((k) => !ids.has(k.id) && makers.get(k.id)?.made === undefined).length
  }
})

const existingKey = (ctx: AdminContext, keyId: string) =>
  apiKeyById(ctx.store.sql, keyId).pipe(
    // A key that can't be read may still be there.
    Effect.mapError((e) =>
      e._tag === "KeyNotFoundError" ? refused(404, "key_not_found") : new Unavailable({ service: SERVICE })
    )
  )

/** Refuses a change past what the caller holds, or one that would leave nobody with access:manage. */
const checkChange = Effect.fnUntraced(function* (ctx: AdminContext, caller: KeyCaller, command: KeyCommand) {
  if (command.action === "create") {
    const past = caller.checkCreate(command.scopes, command.days)
    return past === undefined ? undefined : yield* refusedBy(past)
  }
  const target: APIKey = yield* existingKey(ctx, command.keyId)
  const scopes = command.action === "set-scopes" ? command.scopes : []
  const past =
    command.action === "rotate"
      ? caller.checkRotate(target)
      : command.action === "revoke"
        ? caller.checkRevoke(target)
        : caller.checkSetScopes(target, scopes)
  if (past !== undefined) return yield* refusedBy(past)
  const access = yield* loadAccess(ctx.rootDir).pipe(orUnavailable(SERVICE))
  const guard = yield* loadGuard(ctx.store, access).pipe(orUnavailable(SERVICE))
  const lockout = guard.checkKeyChange(caller.keyId(), target, command.action, scopes)
  if (lockout !== undefined) return yield* refusedBy(lockout)
})

const write = Effect.fnUntraced(function* (
  ctx: AdminContext,
  p: Principal,
  holds: ReadonlyArray<string>,
  command: KeyCommand
) {
  const sql = ctx.store.sql
  const shown = (k: APIKey) =>
    Effect.map(keyMakers(sql), (makers) => publicKey(k, makers.get(k.id), holds.includes("access:read")))
  switch (command.action) {
    case "create": {
      const made = yield* createAPIKey(sql, command.name, command.scopes, command.days, makerOf(p))
      return done({ key: yield* shown(made.key), secret: made.raw }, 201)
    }
    case "rotate": {
      const made = yield* rotateAPIKey(sql, command.keyId, makerOf(p))
      return done({ key: yield* shown(made.key), secret: made.raw })
    }
    case "revoke":
      return done({ key: yield* shown(yield* revokeAPIKey(sql, command.keyId)) })
    case "set-scopes":
      return done({ key: yield* shown(yield* setAPIKeyScopes(sql, command.keyId, command.scopes)) })
  }
})

/** Makes one change for p. From the checks to the write, nothing else changes keys or access. */
export const changeKey = Effect.fnUntraced(function* (ctx: AdminContext, p: Principal, command: KeyCommand) {
  return yield* ctx.lock.withPermits(1)(
    Effect.gen(function* () {
      const caller = yield* currentCaller(ctx, p, SERVICE)
      if (!caller.holds.includes("keys:manage")) return yield* refused(403, "insufficient_permissions")
      yield* checkChange(ctx, caller, command)
      yield* ctx.beforeWrite
      return yield* write(ctx, p, caller.holds, command).pipe(orUnavailable(SERVICE))
    })
  )
})
