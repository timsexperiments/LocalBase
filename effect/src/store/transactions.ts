// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Every transaction goes through {@link transaction}, naming its site. A writable store begins each
 * one `BEGIN IMMEDIATE`, so a read that doesn't need one queues behind writers for nothing. A new
 * site fails the store test that reads the sources until it is in TRANSACTION_SITES, with what it is
 * for. The names are Go's (internal/store/transactions_test.go), so the two lists can be compared.
 */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"

/** What each transaction is for. Sites of units not yet ported stay listed, as Go lists them. */
export const TRANSACTION_SITES: Readonly<Record<string, string>> = {
  "auth.InviteUser": "write",
  "auth.ReplaceUserRoles": "write",
  "auth.SetUserStatus": "write",
  "auth.RemoveUser": "write",
  "auth.IssueMagicLink": "write",
  "auth.ConsumeMagicLink": "write",
  "auth.AdoptBindingIssuers": "write",
  "auth.AdoptBindingIssuer": "write",
  "auth.ApplyPolicy": "write",
  "auth.ClearPolicy": "write",
  "auth.IssueLocalLink": "write",
  "auth.evaluatePolicy": "both: ResolvePolicy reads first, and writes only to claim an invitation",
  "usage.write": "write",
  "store.migrate": "write",
  "store.SaveConfig": "write",
  "store.SaveConfigMarking": "write",
  "store.MarkRestartPendingUnlessChanged": "write",
  "store.AcknowledgeStatic": "write"
}

/** Runs effect in a transaction of sql, as site: one of TRANSACTION_SITES. */
export const transaction = <A, E, R>(sql: SqlClient.SqlClient, site: string, effect: Effect.Effect<A, E, R>) =>
  sql.withTransaction(effect).pipe(Effect.withSpan(`store.transaction ${site}`))
