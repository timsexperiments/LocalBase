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
import { loadAccess } from "./access.ts"
import type { Principal } from "./auth.ts"
import type { KeyCaller } from "./authority.ts"
import { loadGuard } from "./guard.ts"
import { publicKey } from "./keys.ts"
import { type AdminContext, currentCaller, done, refusedBy } from "./operation.ts"

export type KeyCommand =
  | { readonly action: "create"; readonly name: string; readonly scopes: ReadonlyArray<string>; readonly days: number }
  | { readonly action: "rotate" | "revoke"; readonly keyId: string }
  | { readonly action: "set-scopes"; readonly keyId: string; readonly scopes: ReadonlyArray<string> }

const SERVICE = "Key management"

export const listKeys = Effect.fn("admin.listKeys")(function* (ctx: AdminContext) {
  const keys = yield* listAPIKeys(ctx.store.sql).pipe(orUnavailable(SERVICE))
  return done({ keys: keys.map(publicKey) })
})

const existingKey = (ctx: AdminContext, keyId: string) =>
  apiKeyById(ctx.store.sql, keyId).pipe(
    // A key that can't be read may still be there.
    Effect.mapError((e) =>
      e._tag === "KeyNotFoundError" ? refused(404, "key_not_found") : new Unavailable({ service: SERVICE })
    )
  )

/** Refuses a change past what the caller holds, or one that would leave nobody with access:manage. */
const checkChange = Effect.fn("admin.checkKeyChange")(function* (
  ctx: AdminContext,
  caller: KeyCaller,
  command: KeyCommand
) {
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

const write = (ctx: AdminContext, command: KeyCommand) => {
  const sql = ctx.store.sql
  switch (command.action) {
    case "create":
      return createAPIKey(sql, command.name, command.scopes, command.days).pipe(
        Effect.map((made) => done({ key: publicKey(made.key), secret: made.raw }, 201))
      )
    case "rotate":
      return rotateAPIKey(sql, command.keyId).pipe(
        Effect.map((made) => done({ key: publicKey(made.key), secret: made.raw }))
      )
    case "revoke":
      return revokeAPIKey(sql, command.keyId).pipe(Effect.map((k) => done({ key: publicKey(k) })))
    case "set-scopes":
      return setAPIKeyScopes(sql, command.keyId, command.scopes).pipe(Effect.map((k) => done({ key: publicKey(k) })))
  }
}

/** Makes one change for p. From the checks to the write, nothing else changes keys or access. */
export const changeKey = Effect.fn("admin.changeKey")(function* (ctx: AdminContext, p: Principal, command: KeyCommand) {
  return yield* ctx.lock.withPermits(1)(
    Effect.gen(function* () {
      const caller = yield* currentCaller(ctx, p, SERVICE)
      if (!caller.holds.includes("keys:manage")) return yield* refused(403, "insufficient_permissions")
      yield* checkChange(ctx, caller, command)
      yield* ctx.beforeWrite
      return yield* write(ctx, command).pipe(orUnavailable(SERVICE))
    })
  )
})
