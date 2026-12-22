// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** API keys: what may be listed and changed, and by whom. */
import { Effect } from "effect"
import type { Principal } from "../../../auth/auth.ts"
import type { KeyCaller } from "../../../auth/authority.ts"
import { loadAccess } from "../../../auth/access.ts"
import { loadGuard } from "../../../auth/guard.ts"
import { publicKey, validScopes } from "../../../auth/keys.ts"
import { byteLen } from "../../../auth/web.ts"
import { trimWhitespace } from "../../../obs/otlpconfig.ts"
import {
  type APIKey,
  apiKeyById,
  createAPIKey,
  listAPIKeys,
  revokeAPIKey,
  rotateAPIKey,
  setAPIKeyScopes
} from "../../../store/keys.ts"
import { onlyFields, strictDecode } from "../../httpx/management.ts"
import { type AdminContext, currentCaller, done, orUnavailable, refused, refusedBy, Unavailable } from "./operation.ts"

export type KeyCommand =
  | { readonly action: "create"; readonly name: string; readonly scopes: ReadonlyArray<string>; readonly days: number }
  | { readonly action: "rotate" | "revoke"; readonly keyId: string }
  | { readonly action: "set-scopes"; readonly keyId: string; readonly scopes: ReadonlyArray<string> }

const SERVICE = "Key management"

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
