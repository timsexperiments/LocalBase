// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Turning web search on and off. */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { type Permission, PERMISSIONS } from "../auth/auth.ts"
import { setSetting, setting, WEB_SEARCH_KEY, WEB_SEARCH_ROLES_KEY } from "../store/settings.ts"
import { transaction } from "../store/transactions.ts"

type Sql = SqlClient.SqlClient

const PERMISSION: Permission = "web:search"
/** Came later too, so a role without it may still have been made to do everything. */
const NEWER: ReadonlyArray<Permission> = [PERMISSION, "tools:manage"]

export interface Allowed {
  readonly id: string
  readonly name: string
}
export interface Saved {
  /** The roles that were given the permission by this. */
  readonly roles: ReadonlyArray<Allowed>
  /** They weren't looked at yet, since whoever saved this may not change what roles may do. */
  readonly waiting: boolean
}

/**
 * Lets the roles that hold every older permission search. Nobody can grant what they don't hold, so
 * without this an administrator whose role was made before there was web search could give it to nobody.
 */
const allowFullRoles = (sql: Sql) =>
  Effect.gen(function* () {
    const others = PERMISSIONS.filter((p) => !NEWER.includes(p))
    const roles = yield* sql<Allowed>`SELECT r.id, r.name FROM auth_roles r
      JOIN auth_role_permissions p ON p.role_id = r.id
      GROUP BY r.id HAVING SUM(${sql.in("p.permission", others)}) = ${others.length} AND SUM(p.permission = ${PERMISSION}) = 0 ORDER BY r.name`
    for (const { id } of roles)
      yield* sql`INSERT INTO auth_role_permissions (role_id, permission) VALUES (${id}, ${PERMISSION})`
    return roles
  })

/**
 * Keeps the search service's address: "" turns web search off. The first time someone who manages access
 * saves one, full roles get the permission. One taken away later stays away.
 */
export const setWebSearch = (sql: Sql, address: string, managesAccess: boolean) =>
  transaction(
    sql,
    Effect.gen(function* () {
      if (address !== "" || (yield* setting(sql, WEB_SEARCH_KEY)) !== undefined)
        yield* setSetting(sql, WEB_SEARCH_KEY, address)
      const isDue = address !== "" && (yield* setting(sql, WEB_SEARCH_ROLES_KEY)) === undefined
      if (!isDue || !managesAccess) return { roles: [], waiting: isDue } satisfies Saved
      yield* setSetting(sql, WEB_SEARCH_ROLES_KEY, "set")
      return { roles: yield* allowFullRoles(sql), waiting: false } satisfies Saved
    })
  )

/** How the audit log names one role's change, among those of access. */
export const ALLOWED = { area: "access", action: "allow-web-search", targetKind: "role" } as const
