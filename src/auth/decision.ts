// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a policy grants a verified browser identity. */
import { Data, Effect } from "effect"
import { transaction } from "../store/transactions.ts"
import { uuid } from "../store/keys.ts"
import { canonical } from "./auth.ts"
import { now } from "./policy.ts"
import { type Db, exec, query, scanInt, scanNullString, scanString } from "./sqlscan.ts"
import { toLower } from "./web.ts"
import { compareBytes } from "../shared/order.ts"

/** A verified browser identity. verifiedEmail is "" when the provider vouched for none. */
export interface Identity {
  readonly issuer: string
  readonly subject: string
  readonly verifiedEmail: string
}

/** What a policy grants an identity. */
export interface Decision {
  readonly matchedRoles: Array<string>
  readonly permissions: Array<string>
}

/** This identity has an invitation to claim, which a read can't do. */
export class PolicyWritesError extends Data.TaggedError("PolicyWritesError")<{ readonly message: string }> {
  constructor() {
    super({ message: "the policy has something to write" })
  }
}

const empty = (): Decision => ({ matchedRoles: [], permissions: [] })

interface StoredIdentity {
  userId: string
  status: string
}

/**
 * Evaluates the policy in one pass. readOnly runs it as plain reads, outside any transaction, and stops with
 * PolicyWritesError at anything it would have to write; otherwise it runs in a writing transaction.
 */
export const evaluatePolicy = (db: Db, id: Identity, claim: boolean, readOnly: boolean) => {
  const sql = db.sql
  const body = Effect.gen(function* () {
    const settings = yield* query(sql, `SELECT default_role_id FROM auth_settings WHERE id = 'default'`)
    const setting = settings[0]
    if (setting === undefined) return undefined
    const defaultId = scanNullString(setting, "default_role_id")
    const email = toLower(id.verifiedEmail)
    const lookup = Effect.gen(function* () {
      const rows = yield* query(
        sql,
        `SELECT i.user_id AS user_id, u.status AS status FROM auth_identities i JOIN auth_users u ON i.user_id = u.id
			WHERE i.issuer = ? AND i.subject = ?`,
        id.issuer,
        id.subject
      )
      const r = rows[0]
      if (r === undefined) return undefined
      const s: StoredIdentity = {
        userId: yield* scanString(r, "user_id", 0),
        status: yield* scanString(r, "status", 1)
      }
      return s
    })
    let si = yield* lookup
    // An account linked to a removed person stays out, but can claim a new invitation as any other account can.
    if (email !== "" && (si === undefined || si.status === "removed" || si.status === "pending")) {
      const rows = yield* query(
        sql,
        `SELECT e.user_id AS user_id, u.status AS status, i.issuer AS issuer,
			EXISTS (SELECT 1 FROM auth_users o WHERE o.id = ? AND o.id <> e.user_id) AS another
			FROM auth_user_emails e JOIN auth_users u ON e.user_id = u.id
			LEFT JOIN invitation_issuers i ON i.user_id = e.user_id WHERE e.email = ?`,
        id.subject,
        email
      )
      const r = rows[0]
      if (r !== undefined) {
        const invited = yield* scanString(r, "user_id", 0)
        const status = yield* scanString(r, "status", 1)
        const invitedBy = scanNullString(r, "issuer")
        // A disabled or removed address stays out, whichever provider vouches for it.
        if (status !== "active" && status !== "pending") return empty()
        // Only the provider a person was invited through can claim their record. An email link's subject is the
        // record it was sent for, so one for another record can't.
        const another = (yield* scanInt(r, "another", 3)) === 1
        const open = si === undefined || status === "pending"
        if (claim && open && !another && invitedBy !== undefined && invitedBy === id.issuer) {
          if (readOnly) return yield* new PolicyWritesError()
          const ts = now()
          yield* exec(
            sql,
            `INSERT INTO auth_identities (id, user_id, issuer, subject, verified_email, created_at, last_seen_at)
				VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (issuer, subject) DO UPDATE SET user_id = excluded.user_id,
				verified_email = excluded.verified_email, created_at = excluded.created_at, last_seen_at = excluded.last_seen_at`,
            uuid(),
            invited,
            id.issuer,
            id.subject,
            email,
            ts,
            ts
          )
          si = yield* lookup
          if (si === undefined || si.userId !== invited) return empty()
          if (si.status === "pending") {
            yield* exec(sql, `UPDATE auth_users SET status = 'active', updated_at = ? WHERE id = ?`, ts, invited)
            si.status = "active"
          }
        }
      }
    }
    if (si !== undefined && si.status !== "active") return empty()
    const roleIds = new Set<string>()
    if (defaultId !== undefined) roleIds.add(defaultId)
    const collect = (statement: string, ...params: ReadonlyArray<unknown>) =>
      Effect.gen(function* () {
        for (const r of yield* query(sql, statement, ...params)) roleIds.add(yield* scanString(r, "role_id", 0))
      })
    yield* collect(
      `SELECT role_id FROM auth_subject_role_bindings WHERE issuer = ? AND subject = ?`,
      id.issuer,
      id.subject
    )
    if (email !== "") {
      yield* collect(
        `SELECT b.role_id AS role_id FROM auth_email_role_bindings b JOIN binding_issuers i
			ON i.kind = 'email' AND i.role_id = b.role_id AND i.value = b.email WHERE b.email = ? AND i.issuer = ?`,
        email,
        id.issuer
      )
      const at = email.lastIndexOf("@")
      if (at >= 0) {
        yield* collect(
          `SELECT b.role_id AS role_id FROM auth_domain_role_bindings b JOIN binding_issuers i
			ON i.kind = 'email-domain' AND i.role_id = b.role_id AND i.value = b.domain WHERE b.domain = ? AND i.issuer = ?`,
          email.slice(at + 1),
          id.issuer
        )
      }
    }
    if (si !== undefined) yield* collect(`SELECT role_id FROM auth_user_roles WHERE user_id = ?`, si.userId)
    if (roleIds.size === 0) return empty()
    const matchedRoles: Array<string> = []
    const perms: Array<string> = []
    for (const rid of roleIds) {
      const names = yield* query(sql, `SELECT name FROM auth_roles WHERE id = ?`, rid)
      const row = names[0]
      if (row === undefined) continue // A role that doesn't exist grants nothing, whatever rows still name it.
      matchedRoles.push(yield* scanString(row, "name", 0))
      for (const p of yield* query(sql, `SELECT permission FROM auth_role_permissions WHERE role_id = ?`, rid)) {
        perms.push(yield* scanString(p, "permission", 0))
      }
    }
    matchedRoles.sort(compareBytes)
    const d: Decision = { matchedRoles, permissions: canonical(perms) }
    return d
  })
  return readOnly ? body : transaction(sql, body)
}

/**
 * Evaluates the policy for an identity; undefined when no policy is configured. With claim, an invited
 * (pending) user is linked to the identity on first sign-in with the invited email and activated.
 *
 * It runs on every request from a signed-in person, and nearly always only reads, so it looks first
 * without the write lock. Only a sign-in that has something to claim goes round again with it.
 */
export const resolvePolicy = Effect.fnUntraced(function* (db: Db, id: Identity, claim: boolean) {
  return yield* evaluatePolicy(db, id, claim, true).pipe(
    Effect.catchTag("PolicyWritesError", () => evaluatePolicy(db, id, claim, false))
  )
})
