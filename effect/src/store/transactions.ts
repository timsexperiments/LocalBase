// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"

/**
 * Runs effect in one transaction. A writable store begins it `BEGIN IMMEDIATE`, so don't use this for
 * reads alone: they would queue behind writers. `name` labels the span.
 */
export const transaction = <A, E, R>(sql: SqlClient.SqlClient, name: string, effect: Effect.Effect<A, E, R>) =>
  sql.withTransaction(effect).pipe(Effect.withSpan(`store.transaction ${name}`))
