// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Setting a backup's people against the root being replaced: whom that root keeps out stays out. */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { compareBytes } from "../shared/order.ts"
import { exec, rows, text } from "./db.ts"
import type { Report } from "./report.ts"

type Sql = SqlClient.SqlClient

export interface ComparedUser {
  readonly status: string
  readonly email: string
}

export const readComparedUsers = (sql: Sql) =>
  Effect.gen(function* () {
    const out = new Map<string, ComparedUser>()
    const query = `SELECT u.id, u.status, COALESCE(e.email, '') FROM auth_users u LEFT JOIN auth_user_emails e ON e.user_id = u.id`
    for (const r of yield* rows(sql, query)) out.set(text(r[0]), { status: text(r[1]), email: text(r[2]) })
    return out
  })

/** An account linked to a person. */
interface Linked {
  readonly user: string
  readonly row: ReadonlyArray<unknown>
}

const accountsOf = (sql: Sql) =>
  Effect.map(
    rows(
      sql,
      `SELECT issuer, subject, user_id, id, verified_email, created_at, last_seen_at FROM auth_identities ORDER BY id`
    ),
    (all) =>
      new Map(
        all.map((row): [string, Linked] => [JSON.stringify([text(row[0]), text(row[1])]), { user: text(row[2]), row }])
      )
  )

/** Links an account to the person this root links it to. A row's own id can be taken in the backup. */
const link = (staged: Sql, { row }: Linked) =>
  Effect.gen(function* () {
    const [issuer, subject, user, id, ...rest] = row
    yield* exec(staged, `DELETE FROM auth_identities WHERE id = ? OR (issuer = ? AND subject = ?)`, [
      id,
      issuer,
      subject
    ])
    yield* exec(
      staged,
      `INSERT INTO auth_identities (issuer, subject, user_id, id, verified_email, created_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [issuer, subject, user, id, ...rest]
    )
  })

const putUser = (staged: Sql, cur: Sql, id: string) =>
  Effect.gen(function* () {
    const [row = []] = yield* rows(cur, `SELECT id, status, created_at, updated_at FROM auth_users WHERE id = ?`, [id])
    yield* exec(
      staged,
      `INSERT INTO auth_users (id, status, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET
        status = excluded.status, created_at = excluded.created_at, updated_at = excluded.updated_at`,
      row
    )
  })

/**
 * Replaces a backup's record of someone with the one this root has made since: its status, provider, roles by
 * name, and accounts. It returns the roles the backup doesn't have.
 */
const carryOver = (staged: Sql, cur: Sql, was: string, id: string, email: string, linked: Iterable<Linked>) =>
  Effect.gen(function* () {
    for (const user of new Set([was, id])) {
      for (const table of ["auth_user_emails", "auth_user_roles", "invitation_issuers", "auth_identities"]) {
        yield* exec(staged, `DELETE FROM ${table} WHERE user_id = ?`, [user])
      }
    }
    if (was !== id) yield* exec(staged, `UPDATE auth_users SET status = 'removed' WHERE id = ?`, [was])
    yield* putUser(staged, cur, id)
    yield* exec(staged, `INSERT INTO auth_user_emails (user_id, email) VALUES (?, ?)`, [id, email])
    for (const [issuer] of yield* rows(cur, `SELECT issuer FROM invitation_issuers WHERE user_id = ?`, [id])) {
      yield* exec(staged, `INSERT INTO invitation_issuers (user_id, issuer) VALUES (?, ?)`, [id, issuer])
    }
    for (const account of linked) if (account.user === id) yield* link(staged, account)
    const roles: Array<string> = []
    const missing: Array<string> = []
    const named = `SELECT r.name FROM auth_user_roles ur JOIN auth_roles r ON r.id = ur.role_id WHERE ur.user_id = ?`
    for (const [name] of yield* rows(cur, named, [id])) {
      const [role] = yield* rows(staged, `SELECT id FROM auth_roles WHERE name = ?`, [name])
      if (role === undefined) missing.push(text(name))
      else {
        yield* exec(staged, `INSERT INTO auth_user_roles (user_id, role_id) VALUES (?, ?)`, [id, role[0]])
        roles.push(text(name))
      }
    }
    return { roles: roles.sort(compareBytes), missing: missing.sort(compareBytes) }
  })

/** Changes the backup's people to what the root being replaced says of them, and reports it. */
export const comparePeople = (staged: Sql, cur: Sql, rep: Report) =>
  Effect.gen(function* () {
    const usersNow = yield* readComparedUsers(cur)
    const usersBacked = yield* readComparedUsers(staged)
    const accountsNow = yield* accountsOf(cur)
    const accountsBacked = yield* accountsOf(staged)
    const keptOut = (account: Linked) => usersNow.get(account.user)?.status === "removed"
    // Those with an account in the backup that this root has shut out since. An older version kept their record.
    const replaced = new Set<string>()
    for (const [key, { user }] of accountsBacked) {
      const now = accountsNow.get(key)
      if (now !== undefined && now.user !== user && keptOut(now)) replaced.add(user)
    }
    // An id survives within one root's lineage. The address is the fallback.
    const byEmail = new Map<string, string>()
    for (const [id, u] of usersNow) if (u.email !== "") byEmail.set(u.email, id)
    for (const [id, u] of usersBacked) {
      const owner = u.email === "" ? undefined : byEmail.get(u.email)
      const known = usersNow.get(id)
      // Removed and invited again since.
      if (owner !== undefined && (owner === id ? replaced.has(id) : known?.status === "removed")) {
        const kept = yield* carryOver(staged, cur, id, owner, u.email, accountsNow.values())
        rep.peopleInvitedAgain.push({ email: u.email, status: usersNow.get(owner)?.status ?? "", ...kept })
        continue
      }
      const was = known ?? (owner === undefined ? undefined : usersNow.get(owner))
      if (was === undefined) {
        if (u.status !== "removed") rep.returningUsers++
      } else if (was.status === u.status) {
        // the same
      } else if (was.status === "removed" || was.status === "disabled") {
        yield* exec(staged, `UPDATE auth_users SET status = ? WHERE id = ?`, [was.status, id])
        rep.userStatusesKept++
      } else {
        rep.usersGoingBackToAnOlderStatus++
      }
    }
    // Without its link to a removed record, an account would count as a stranger and get the default role.
    for (const account of accountsNow.values()) {
      if (!keptOut(account)) continue
      yield* putUser(staged, cur, account.user)
      yield* link(staged, account)
    }
    // An account this root no longer links to a person must not come back as theirs.
    for (const [key, { user, row }] of yield* accountsOf(staged)) {
      if (!usersNow.has(user) || accountsNow.get(key)?.user === user) continue
      yield* exec(staged, `DELETE FROM auth_identities WHERE issuer = ? AND subject = ?`, [row[0], row[1]])
    }
  })
