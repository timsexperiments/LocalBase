// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Turning web search on and off, and who may use it then. */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import type { BrowserAccess } from "../auth/access.ts"
import type { Permission } from "../auth/auth.ts"
import { type AgedRole, agedRoles, FIRST, grantCommand, heldByRole, noteRoles } from "../auth/roleAge.ts"
import { setSetting, setting, WEB_SEARCH_KEY, WEB_SEARCH_ROLES_KEY } from "../store/settings.ts"
import { transaction } from "../store/transactions.ts"

type Sql = SqlClient.SqlClient

const PERMISSION: Permission = "web:search"
/** Every permission there was before it. Later ones say nothing about a role from then, so never add to these. */
const EARLIER: ReadonlyArray<Permission> = [
  ...FIRST,
  "inference:decision",
  "sessions:read",
  "sessions:revoke",
  "system:read",
  "system:manage"
]

export interface Allowed {
  readonly id: string
  readonly name: string
}
export interface Saved {
  /** The roles that were given the permission by this. */
  readonly roles: ReadonlyArray<Allowed>
  /** Some would be, but whoever saved this may not change what roles may do. */
  readonly waiting: boolean
  /**
   * Why nobody who signs in may search, when that is so: no role allows it, or, without roles, the
   * permissions of everyone who signs in don't.
   */
  readonly nobody: "roles" | "sign-in" | undefined
  /** With "roles": the command that lets the administrators' role search. */
  readonly command: string | undefined
}

/** Web search is newer than the role, which holds everything from before it: it was not limited. */
const isDue = (r: AgedRole) => r.newer.includes(PERMISSION) && EARLIER.every((p) => r.held.includes(p))

/** The role to name in the command: of those that manage access, the one that may do most. */
const administrators = (roles: ReadonlyArray<AgedRole>) =>
  roles.filter((r) => r.held.includes("access:manage")).sort((a, b) => b.held.length - a.held.length)[0]

const whoLacks = (
  roles: ReadonlyArray<AgedRole>,
  signIn: BrowserAccess | undefined
): Pick<Saved, "nobody" | "command"> => {
  const none = { nobody: undefined, command: undefined }
  if (signIn === undefined) return none
  if (roles.length === 0) return signIn.permissions.includes(PERMISSION) ? none : { ...none, nobody: "sign-in" }
  if (roles.some((r) => r.held.includes(PERMISSION))) return none
  const role = administrators(roles)
  return { nobody: "roles", command: role && grantCommand(role.name, PERMISSION) }
}

/**
 * Keeps the search service's address: "" turns web search off. The first time someone who manages access
 * saves one, roles that are older than this permission, and hold every one from before it, get it. One taken away
 * later stays away. `signIn` is how people sign in, undefined when they don't.
 */
export const setWebSearch = (sql: Sql, address: string, managesAccess: boolean, signIn: BrowserAccess | undefined) =>
  transaction(
    sql,
    Effect.gen(function* () {
      if (address !== "" || (yield* setting(sql, WEB_SEARCH_KEY)) !== undefined)
        yield* setSetting(sql, WEB_SEARCH_KEY, address)
      const nothing: Saved = { roles: [], waiting: false, nobody: undefined, command: undefined }
      if (address === "") return nothing
      const isFirst = (yield* setting(sql, WEB_SEARCH_ROLES_KEY)) === undefined
      const due = isFirst ? (yield* agedRoles(sql)).filter(isDue) : []
      if (isFirst && managesAccess) {
        yield* setSetting(sql, WEB_SEARCH_ROLES_KEY, "set")
        if (due.length > 0) {
          const before = yield* heldByRole(sql)
          for (const { id } of due)
            yield* sql`INSERT INTO auth_role_permissions (role_id, permission) VALUES (${id}, ${PERMISSION})`
          yield* noteRoles(sql, before)
        }
      }
      return {
        roles: managesAccess ? due.map(({ id, name }) => ({ id, name })) : [],
        waiting: !managesAccess && due.length > 0,
        ...whoLacks(yield* agedRoles(sql), signIn)
      } satisfies Saved
    })
  )

/** How the audit log names one role's change, among those of access. */
export const ALLOWED = { area: "access", action: "allow-web-search", targetKind: "role" } as const
