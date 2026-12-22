// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Effect } from "effect"
import type { SqlClient } from "effect/sql"

/**
 * Runs effect in one transaction. A writable store begins it `BEGIN IMMEDIATE`, so don't use this for
 * reads alone: they would queue behind writers.
 */
export const transaction = <A, E, R>(sql: SqlClient.SqlClient, effect: Effect.Effect<A, E, R>) =>
  sql.withTransaction(effect)
