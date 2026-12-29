// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Turning web search on and off. */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { type Permission, PERMISSIONS } from "../auth/auth.ts"
import { setSetting, setting, WEB_SEARCH_KEY } from "../store/settings.ts"
import { transaction } from "../store/transactions.ts"

type Sql = SqlClient.SqlClient

const PERMISSION: Permission = "web:search"

/**
 * Lets the roles that hold every other permission search. Nobody can grant what they don't hold, so
 * without this an administrator whose role was made before there was web search could give it to nobody.
 */
const allowFullRoles = (sql: Sql) => {
  const others = PERMISSIONS.filter((p) => p !== PERMISSION)
  return sql`INSERT OR IGNORE INTO auth_role_permissions (role_id, permission)
    SELECT role_id, ${PERMISSION} FROM auth_role_permissions WHERE ${sql.in("permission", others)}
    GROUP BY role_id HAVING COUNT(*) = ${others.length}`.pipe(Effect.asVoid)
}

/**
 * Keeps the search service's address: "" turns web search off. The first time one is set, full roles
 * get the permission; one taken away later stays away.
 */
export const setWebSearch = (sql: Sql, address: string) =>
  transaction(
    sql,
    Effect.gen(function* () {
      const isFirst = address !== "" && (yield* setting(sql, WEB_SEARCH_KEY)) === undefined
      if (isFirst) yield* allowFullRoles(sql)
      if (address !== "" || (yield* setting(sql, WEB_SEARCH_KEY)) !== undefined)
        yield* setSetting(sql, WEB_SEARCH_KEY, address)
    })
  )
