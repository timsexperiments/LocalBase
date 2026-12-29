// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Managed users, browser sessions and magic links: people are
 * invited by email with roles, pending until their first sign-in, then active; disabled or removed by
 * an admin.
 */
import { Data, Effect } from "effect"
import { createHash, randomBytes } from "node:crypto"
import { parseRFC3339 } from "../shared/time.ts"
import { uuid } from "../store/keys.ts"
import { dropOrphans, setOwnerEmail } from "../store/tools.ts"
import { transaction } from "../store/transactions.ts"
import type { Identity } from "./decision.ts"
import { AccessError, joinComma, now, validEmail, validRoleName } from "./policy.ts"
import { type Db, exec, query, scanInt, scanNullString, scanString, type Sql } from "./sqlscan.ts"
import { byteLen, toLower } from "./web.ts"
import { compareBytes } from "../shared/order.ts"

/** A managed user. issuer is the sign-in provider that can claim the record, or "". */
export interface User {
  readonly id: string
  readonly email: string
  readonly status: string
  readonly roles: Array<string>
  readonly issuer: string
  readonly createdAt: string
  readonly updatedAt: string
}

export const userValue = (u: User): Record<string, unknown> => {
  const out: Record<string, unknown> = { id: u.id, email: u.email, status: u.status, roles: u.roles }
  if (u.issuer !== "") out["issuer"] = u.issuer
  out["createdAt"] = u.createdAt
  out["updatedAt"] = u.updatedAt
  return out
}

/** Input a user call refuses before reading anything. */
export class UserValidationError extends Data.TaggedError("UserValidationError")<{ readonly message: string }> {
  constructor() {
    super({ message: "validation_failed" })
  }
}

const notFound = (email: string) =>
  new AccessError({ code: "managed-user-not-found", message: `Managed user ${email} was not found.` })

export const userByEmail = Effect.fnUntraced(function* (sql: Sql, email: string) {
  const rows = yield* query(
    sql,
    `SELECT u.id AS id, e.email AS email, u.status AS status, COALESCE(i.issuer, '') AS issuer, u.created_at AS created_at,
		u.updated_at AS updated_at FROM auth_user_emails e
		JOIN auth_users u ON e.user_id = u.id LEFT JOIN invitation_issuers i ON i.user_id = u.id WHERE e.email = ?`,
    email
  )
  const r = rows[0]
  if (r === undefined) return yield* notFound(email)
  const id = yield* scanString(r, "id", 0)
  const roles: Array<string> = []
  for (const row of yield* query(
    sql,
    `SELECT r.name AS name FROM auth_user_roles ur JOIN auth_roles r ON ur.role_id = r.id WHERE ur.user_id = ?`,
    id
  )) {
    roles.push(yield* scanString(row, "name", 0))
  }
  roles.sort(compareBytes)
  const u: User = {
    id,
    email: yield* scanString(r, "email", 1),
    status: yield* scanString(r, "status", 2),
    issuer: yield* scanString(r, "issuer", 3),
    createdAt: yield* scanString(r, "created_at", 4),
    updatedAt: yield* scanString(r, "updated_at", 5),
    roles
  }
  return u
})

/** Managed users, by email; removed ones only when asked for. */
export const listUsers = Effect.fnUntraced(function* (db: Db, removed = false) {
  const rows = yield* query(
    db.sql,
    `SELECT e.email AS email FROM auth_user_emails e JOIN auth_users u ON e.user_id = u.id
		WHERE ? OR u.status != 'removed' ORDER BY e.email`,
    removed ? 1 : 0
  )
  const out: Array<User> = []
  for (const r of rows) out.push(yield* userByEmail(db.sql, yield* scanString(r, "email", 0)))
  return out
})

const requirePolicy = (sql: Sql) =>
  Effect.flatMap(query(sql, `SELECT id FROM auth_settings WHERE id = 'default'`), (rows) =>
    rows.length === 0
      ? Effect.fail(
          new AccessError({ code: "policy-not-configured", message: "Configure a browser access policy first." })
        )
      : Effect.void
  )

const roleIds = (sql: Sql, roles: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const ids = new Map<string, string>()
    const lacking: Array<string> = []
    for (const r of roles) {
      const row = (yield* query(sql, `SELECT id FROM auth_roles WHERE name = ?`, r))[0]
      if (row === undefined) lacking.push(r)
      else ids.set(r, yield* scanString(row, "id", 0))
    }
    if (lacking.length > 0) {
      return yield* new AccessError({
        code: "role-not-found",
        message: `Unknown browser access role: ${joinComma(lacking)}.`
      })
    }
    return ids
  })

const validRoles = (roles: ReadonlyArray<string>): boolean => {
  if (roles.length > 64) return false
  const seen = new Set<string>()
  for (const r of roles) {
    if (!validRoleName(r) || byteLen(r) > 64 || seen.has(r)) return false
    seen.add(r)
  }
  return true
}

/**
 * The sessions of a person: those of an account linked to them (their record's id is ?1), of their email links, and
 * of any account with their address (?2) that isn't someone else's.
 */
// SQLite's LOWER is toLower: A to Z only.
const THEIR_SESSIONS = `FROM auth_browser_sessions AS s WHERE s.subject = ?1
		OR EXISTS (SELECT 1 FROM auth_identities i WHERE i.issuer = s.issuer AND i.subject = s.subject AND i.user_id = ?1)
		OR LOWER(s.verified_email) = ?2 AND NOT EXISTS (SELECT 1 FROM auth_identities i JOIN auth_users u ON u.id = i.user_id
			WHERE i.issuer = s.issuer AND i.subject = s.subject AND u.status <> 'removed')`

/** Ends a person's sessions and unused email link, and says how many sessions. */
const endSessions = Effect.fnUntraced(function* (sql: Sql, userId: string, email: string) {
  yield* exec(sql, `DELETE FROM auth_magic_link_tokens WHERE user_id = ?`, userId)
  return yield* exec(sql, `DELETE ${THEIR_SESSIONS}`, userId, email)
})

/** The accounts that signing out this address signs out. */
export const signedInAs = Effect.fnUntraced(function* (db: Db, rawEmail: string) {
  const email = validEmail(rawEmail)
  const row = (yield* query(db.sql, `SELECT user_id FROM auth_user_emails WHERE email = ?`, email))[0]
  const id = row === undefined ? "" : yield* scanString(row, "user_id", 0)
  const out: Array<Identity> = []
  for (const r of yield* query(
    db.sql,
    `SELECT DISTINCT s.issuer, s.subject, s.verified_email ${THEIR_SESSIONS}`,
    id,
    email
  )) {
    out.push({
      issuer: yield* scanString(r, "issuer", 0),
      subject: yield* scanString(r, "subject", 1),
      verifiedEmail: scanNullString(r, "verified_email") ?? ""
    })
  }
  return out
})

/** Signs out everyone who signed in as this address, with a record here or without. */
export const signOutPerson = Effect.fnUntraced(function* (db: Db, rawEmail: string) {
  const email = validEmail(rawEmail)
  if (email === "") return yield* new UserValidationError()
  const sql = db.sql
  return yield* transaction(
    sql,
    Effect.gen(function* () {
      const known = yield* query(sql, `SELECT 1 FROM auth_user_emails WHERE email = ?`, email)
      const user = known.length === 0 ? undefined : yield* userByEmail(sql, email)
      return { ended: yield* endSessions(sql, user?.id ?? "", email), user }
    })
  )
})

/**
 * Creates a managed user as pending. Only a sign-in through issuer can claim the record; with none, nothing can
 * until one is named. An address that was removed gets a new record, so nothing of the old one comes with it. The
 * old one stays without its address: accounts linked to it stay out unless they claim the new invitation.
 */
export const inviteUser = Effect.fnUntraced(function* (
  db: Db,
  rawEmail: string,
  roles: ReadonlyArray<string>,
  issuer: string
) {
  const email = validEmail(rawEmail)
  if (email === "" || roles.length === 0 || !validRoles(roles)) return yield* new UserValidationError()
  const sql = db.sql
  return yield* transaction(
    sql,
    Effect.gen(function* () {
      yield* requirePolicy(sql)
      const ids = yield* roleIds(sql, roles)
      const found = (yield* query(
        sql,
        `SELECT e.user_id AS user_id, u.status AS status FROM auth_user_emails e JOIN auth_users u ON e.user_id = u.id WHERE e.email = ?`,
        email
      ))[0]
      const ts = now()
      const userId = uuid()
      yield* exec(
        sql,
        `INSERT INTO auth_users (id, status, created_at, updated_at) VALUES (?, 'pending', ?, ?)`,
        userId,
        ts,
        ts
      )
      if (found === undefined) {
        yield* exec(sql, `INSERT INTO auth_user_emails (user_id, email) VALUES (?, ?)`, userId, email)
      } else {
        const removed = yield* scanString(found, "user_id", 0)
        if ((yield* scanString(found, "status", 1)) !== "removed") {
          return yield* new AccessError({
            code: "managed-user-exists",
            message: `Managed user ${email} already exists.`
          })
        }
        // A sign-in that was under way when they were removed can have left one.
        yield* endSessions(sql, removed, email)
        yield* exec(sql, `UPDATE auth_user_emails SET user_id = ? WHERE user_id = ?`, userId, removed)
      }
      for (const r of roles) {
        yield* exec(sql, `INSERT INTO auth_user_roles (user_id, role_id) VALUES (?, ?)`, userId, ids.get(r))
      }
      if (issuer !== "")
        yield* exec(sql, `INSERT INTO invitation_issuers (user_id, issuer) VALUES (?, ?)`, userId, issuer)
      return yield* userByEmail(sql, email)
    })
  )
})

/** Whether two role lists name the same roles, in any order. */
export const sameRoles = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean => {
  const x = [...new Set(a)].sort(compareBytes)
  const y = [...new Set(b)].sort(compareBytes)
  return x.length === y.length && x.every((v, i) => v === y[i])
}

/**
 * Sets a managed user's roles. changed says whether they were another set, from the read before the
 * write; when they weren't, nothing is written.
 */
export const replaceUserRoles = Effect.fnUntraced(function* (db: Db, rawEmail: string, roles: ReadonlyArray<string>) {
  const email = validEmail(rawEmail)
  if (email === "" || !validRoles(roles)) return yield* new UserValidationError()
  const sql = db.sql
  return yield* transaction(
    sql,
    Effect.gen(function* () {
      yield* requirePolicy(sql)
      const u = yield* userByEmail(sql, email)
      if (u.status === "removed") return yield* notFound(email)
      if (sameRoles(u.roles, roles)) return { user: u, changed: false } // changing nothing writes nothing
      const ids = yield* roleIds(sql, roles)
      // Otherwise the old roles would stay beside the new ones.
      yield* exec(sql, `DELETE FROM auth_user_roles WHERE user_id = ?`, u.id)
      for (const r of roles) {
        yield* exec(sql, `INSERT INTO auth_user_roles (user_id, role_id) VALUES (?, ?)`, u.id, ids.get(r))
      }
      return { user: yield* userByEmail(sql, email), changed: true }
    })
  )
})

/**
 * Enables (active) or disables a managed user. Either signs them out. changed says whether its status was
 * another; when it wasn't, nothing is written (updatedAt stays).
 */
export const setUserStatus = Effect.fnUntraced(function* (db: Db, rawEmail: string, status: string) {
  const email = validEmail(rawEmail)
  if (email === "") return yield* new UserValidationError()
  const sql = db.sql
  return yield* transaction(
    sql,
    Effect.gen(function* () {
      const u = yield* userByEmail(sql, email)
      if (u.status === "removed") return yield* notFound(email)
      if (u.status === status) return { user: u, changed: false }
      yield* exec(sql, `UPDATE auth_users SET status = ?, updated_at = ? WHERE id = ?`, status, now(), u.id)
      yield* endSessions(sql, u.id, email)
      return { user: yield* userByEmail(sql, email), changed: true }
    })
  )
})

/**
 * Marks a user removed, signs them out, and drops their roles and tool servers. The accounts linked to them stay
 * linked, which is what keeps those out. It returns the user as it was before.
 */
export const removeUser = Effect.fnUntraced(function* (db: Db, rawEmail: string) {
  const email = validEmail(rawEmail)
  if (email === "") return yield* new UserValidationError()
  const sql = db.sql
  return yield* transaction(
    sql,
    Effect.gen(function* () {
      const u = yield* userByEmail(sql, email)
      if (u.status === "removed") return yield* notFound(email)
      for (const q of [
        `DELETE FROM auth_user_roles WHERE user_id = ?`,
        `DELETE FROM invitation_issuers WHERE user_id = ?`
      ]) {
        yield* exec(sql, q, u.id)
      }
      yield* exec(sql, `UPDATE auth_users SET status = 'removed', updated_at = ? WHERE id = ?`, now(), u.id)
      yield* endSessions(sql, u.id, email)
      yield* dropOrphans(sql)
      return u
    })
  )
})

// --- sessions ---------------------------------------------------------------------------

const HOUR_MS = 60 * 60 * 1000
export const SESSION_IDLE_TTL_MS = 7 * 24 * HOUR_MS
export const SESSION_ABSOLUTE_TTL_MS = 30 * 24 * HOUR_MS
export const SESSION_TOUCH_EVERY_MS = HOUR_MS
export const MAGIC_LINK_TTL_MS = 15 * 60 * 1000
export const SESSION_COOKIE_MAX_AGE = SESSION_ABSOLUTE_TTL_MS / 1000

/** An `auth_browser_sessions` row (times in epoch ms). */
export interface Session {
  readonly ownerId: string
  readonly identity: Identity
  readonly createdAt: number
  readonly lastSeen: number
  readonly idleExp: number
  readonly absExp: number
}

export const hashToken = (t: string): string => createHash("sha256").update(t).digest("hex")

/** base64url of n random bytes. */
export const randomToken = (n: number): string => randomBytes(n).toString("base64url")

/** Stores a session and returns its cookie token. The person's tool servers get the address they have now. */
export const createSession = Effect.fnUntraced(function* (db: Db, ownerId: string, id: Identity) {
  const t = Date.now()
  // Tidying only: an expired row is refused when read, whether or not this removes it.
  yield* exec(
    db.sql,
    `DELETE FROM auth_browser_sessions WHERE idle_expires_at <= ? OR absolute_expires_at <= ?`,
    t,
    t
  ).pipe(Effect.catch((e) => db.writeFailed("session-tidy", e)))
  const token = randomToken(32)
  yield* exec(
    db.sql,
    `INSERT INTO auth_browser_sessions (token_hash, owner_id, issuer, subject, verified_email,
		created_at, last_seen_at, idle_expires_at, absolute_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    hashToken(token),
    ownerId,
    id.issuer,
    id.subject,
    id.verifiedEmail === "" ? null : id.verifiedEmail,
    t,
    t,
    t + SESSION_IDLE_TTL_MS,
    t + SESSION_ABSOLUTE_TTL_MS
  )
  // Opening their tools does this too, so it needn't keep anyone out.
  yield* setOwnerEmail(db.sql, { id: ownerId, email: toLower(id.verifiedEmail) }).pipe(
    Effect.catch((e) => db.writeFailed("tool-owner-email", e))
  )
  return token
})

/**
 * Validates a stored session by its token hash at time t, without changing it. The
 * verdict is missing, issuer (not an accepted issuer), expired, valid, or valid-touch (valid and due
 * for a last-seen update).
 */
const checkSession = (sql: Sql, h: string, issuers: ReadonlySet<string>, t: number) =>
  Effect.gen(function* () {
    const r = (yield* query(
      sql,
      `SELECT owner_id, issuer, subject, verified_email, created_at, last_seen_at, idle_expires_at,
		absolute_expires_at FROM auth_browser_sessions WHERE token_hash = ?`,
      h
    ))[0]
    if (r === undefined) return { session: undefined, verdict: "missing" } as const
    const s: Session = {
      ownerId: yield* scanString(r, "owner_id", 0),
      identity: {
        issuer: yield* scanString(r, "issuer", 1),
        subject: yield* scanString(r, "subject", 2),
        verifiedEmail: scanNullString(r, "verified_email") ?? ""
      },
      createdAt: yield* scanInt(r, "created_at", 4),
      lastSeen: yield* scanInt(r, "last_seen_at", 5),
      idleExp: yield* scanInt(r, "idle_expires_at", 6),
      absExp: yield* scanInt(r, "absolute_expires_at", 7)
    }
    if (!issuers.has(s.identity.issuer)) return { session: undefined, verdict: "issuer" } as const
    if (s.idleExp <= t || s.absExp <= t) return { session: undefined, verdict: "expired" } as const
    if (t - s.lastSeen >= SESSION_TOUCH_EVERY_MS) return { session: s, verdict: "valid-touch" } as const
    return { session: s, verdict: "valid" } as const
  })

/** A live session for a cookie token, touching its idle expiry at most hourly; expired ones are deleted. */
export const findSession = Effect.fnUntraced(function* (db: Db, token: string, issuers: ReadonlySet<string>) {
  const h = hashToken(token)
  const t = Date.now()
  const { session, verdict } = yield* checkSession(db.sql, h, issuers, t)
  if (verdict === "expired" || verdict === "issuer") {
    // Refused either way; this only tidies the row, and the verdict comes again if it stays.
    yield* exec(db.sql, `DELETE FROM auth_browser_sessions WHERE token_hash = ?`, h).pipe(
      Effect.catch((e) => db.writeFailed("session-tidy", e))
    )
    return undefined
  }
  if (verdict === "valid-touch") {
    // A failed touch only makes the idle limit come sooner: it fails closed.
    yield* exec(
      db.sql,
      `UPDATE auth_browser_sessions SET last_seen_at = ?, idle_expires_at = ? WHERE token_hash = ?`,
      t,
      t + SESSION_IDLE_TTL_MS,
      h
    ).pipe(Effect.catch((e) => db.writeFailed("session-touch", e)))
  }
  return session
})

/** Someone with a live session. */
export interface SignIn {
  readonly email: string
  readonly issuer: string
  readonly lastSeen: string
}

/** Who has a live session, one line a person, the latest first. */
export const signedIn = Effect.fnUntraced(function* (db: Db) {
  const t = Date.now()
  const rows = yield* query(
    db.sql,
    `SELECT COALESCE(MAX(verified_email), '') AS email, MAX(issuer) AS issuer, MAX(last_seen_at) AS seen FROM auth_browser_sessions
		WHERE idle_expires_at > ? AND absolute_expires_at > ? GROUP BY owner_id ORDER BY MAX(last_seen_at) DESC LIMIT 100`,
    t,
    t
  )
  const out: Array<SignIn> = []
  for (const r of rows) {
    const seen = yield* scanInt(r, "seen", 2)
    out.push({
      email: yield* scanString(r, "email", 0),
      issuer: yield* scanString(r, "issuer", 1),
      lastSeen: new Date(seen).toISOString().replace(/\.\d{3}Z$/, "Z")
    })
  }
  return out
})

/** Signs a cookie token out. A failure leaves that session valid until it expires, so the caller must hear about it. */
export const deleteSession = (db: Db, token: string) =>
  Effect.asVoid(exec(db.sql, `DELETE FROM auth_browser_sessions WHERE token_hash = ?`, hashToken(token)))

// --- magic links ------------------------------------------------------------------------

export const MAGIC_TOKEN = /^[A-Za-z0-9_-]{43}$/

/**
 * A one-time token for an invited or active user who can sign in through issuer, unless their last
 * link is still unused and unexpired; token "" when the address cannot sign in, or no new link is due.
 */
export const issueMagicLink = Effect.fnUntraced(function* (db: Db, rawEmail: string, issuer: string) {
  const none = { token: "", address: "" }
  const email = validEmail(rawEmail)
  if (email === "") return none
  const sql = db.sql
  return yield* transaction(
    sql,
    Effect.gen(function* () {
      const r = (yield* query(
        sql,
        `SELECT u.id AS id, u.status AS status FROM auth_user_emails e JOIN auth_users u ON e.user_id = u.id WHERE e.email = ?
			AND (EXISTS (SELECT 1 FROM invitation_issuers i WHERE i.user_id = u.id AND i.issuer = ?)
				OR EXISTS (SELECT 1 FROM auth_identities a WHERE a.user_id = u.id AND a.issuer = ?))`,
        email,
        issuer,
        issuer
      ))[0]
      if (r === undefined) return none
      const userId = yield* scanString(r, "id", 0)
      const status = yield* scanString(r, "status", 1)
      if (status !== "pending" && status !== "active") return none
      // A link that is still unused and unexpired stays the one that works, so a new request sends
      // nothing. A used link's row is gone, and so is one that couldn't be delivered.
      const pending = (yield* query(sql, `SELECT expires_at FROM auth_magic_link_tokens WHERE user_id = ?`, userId))[0]
      if (pending !== undefined) {
        const t = parseRFC3339(yield* scanString(pending, "expires_at", 0))
        if (t !== undefined && t > Date.now()) return none
      }
      const token = randomToken(32)
      const n = Date.now()
      yield* exec(
        sql,
        `INSERT INTO auth_magic_link_tokens (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)
			ON CONFLICT (user_id) DO UPDATE SET token_hash = excluded.token_hash, created_at = excluded.created_at, expires_at = excluded.expires_at`,
        userId,
        hashToken(token),
        new Date(n + MAGIC_LINK_TTL_MS).toISOString(),
        new Date(n).toISOString()
      )
      return { token, address: email }
    })
  )
})

/** Drops a token (after a failed delivery). */
export const revokeMagicLink = (db: Db, token: string) =>
  MAGIC_TOKEN.test(token)
    ? Effect.asVoid(exec(db.sql, `DELETE FROM auth_magic_link_tokens WHERE token_hash = ?`, hashToken(token)))
    : Effect.void

/** Redeems a token once; undefined when invalid or expired. */
export const consumeMagicLink = Effect.fnUntraced(function* (db: Db, token: string, issuer: string) {
  if (!MAGIC_TOKEN.test(token)) return undefined
  const h = hashToken(token)
  const sql = db.sql
  const row = yield* transaction(
    sql,
    Effect.gen(function* () {
      const found = yield* query(
        sql,
        `SELECT t.user_id AS user_id, t.expires_at AS expires_at, u.status AS status, e.email AS email FROM auth_magic_link_tokens t
			JOIN auth_users u ON t.user_id = u.id JOIN auth_user_emails e ON t.user_id = e.user_id WHERE t.token_hash = ?`,
        h
      ).pipe(Effect.result)
      // Used up first, or not at all: a link that could not be spent must not sign anyone in.
      yield* exec(sql, `DELETE FROM auth_magic_link_tokens WHERE token_hash = ?`, h)
      return found._tag === "Success" ? found.success[0] : undefined
    })
  )
  if (row === undefined) return undefined
  const userId = scanNullString(row, "user_id") ?? ""
  const status = scanNullString(row, "status") ?? ""
  if (status !== "pending" && status !== "active") return undefined
  const t = parseRFC3339(scanNullString(row, "expires_at") ?? "")
  if (t === undefined || t <= Date.now()) return undefined
  const id: Identity = { issuer, subject: userId, verifiedEmail: scanNullString(row, "email") ?? "" }
  return id
})

/** Drops every pending token (serve start without magic link). */
export const clearMagicLinks = (db: Db) => Effect.asVoid(exec(db.sql, `DELETE FROM auth_magic_link_tokens`))
