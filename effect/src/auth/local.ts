// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * One-time local sign-in (internal/auth/local.go, DESIGN §28). Whoever can run the CLI on this root
 * already controls it, so the CLI may hand that person a browser session, as long as it can only be used
 * from this computer. A session therefore has every permission on purpose, and is not an identity anyone
 * else can see or manage.
 */
import { Effect } from "effect"
import { timingSafeEqual } from "node:crypto"
import { transaction } from "../store/transactions.ts"
import { loopbackHost, proxied } from "./loopback.ts"
import { cookie, formOK, readForm } from "./respond.ts"
import { type Db, exec, query, scanInt, scanString, type Sql } from "./sqlscan.ts"
import { hashToken, MAGIC_TOKEN, randomToken, SESSION_TOUCH_EVERY_MS } from "./users.ts"
import { type AuthRequest, header, ipIsLoopback, type SetCookie } from "./web.ts"
import { splitHostPort } from "../shared/address.ts"

export const LOCAL_COOKIE = "localbase-local-session"
export const LOCAL_ONCE_PATH = "/app/login/once"
export const LOCAL_OWNER_ID = "local"
export const LOCAL_LINK_TTL_MS = 10 * 60_000
export const LOCAL_IDLE_TTL_MS = 12 * 3_600_000
export const LOCAL_ABSOLUTE_TTL_MS = 7 * 24 * 3_600_000
/** How many may exist; a new one ends the least recently used. */
export const MAX_LOCAL_SESSIONS = 5

/**
 * Posts the token from the URL fragment, which never reaches a server log and which a link preview
 * cannot use up. Pages pin it by hash.
 */
export const LOCAL_REDEEM_SCRIPT = `const t=location.hash.slice(1);history.replaceState(null,"",location.pathname);const f=document.getElementById("redeem");f.elements.token.value=t;f.submit();`

/**
 * The loopback rule, checked on redeeming and on every later request. The socket alone is not enough: a
 * tunnel or reverse proxy on this machine also connects from loopback, so the Host and the absence of
 * proxy markers are what exclude a remote visitor. Host also stops DNS rebinding.
 */
export const localRequest = (r: AuthRequest): boolean => {
  if (proxied(r) || !loopbackHost(r.host)) return false
  const remote = splitHostPort(r.remoteAddr ?? "")
  if (remote === undefined || !ipIsLoopback(remote.host)) return false
  const local = r.localAddr
  if (local === undefined || !ipIsLoopback(local.address)) return false
  // The Host must name the port this request actually arrived on.
  const port = splitHostPort(r.host)?.port ?? "80"
  return port === String(local.port)
}

const localOrigin = (r: AuthRequest): boolean => {
  const site = header(r.headers, "Sec-Fetch-Site")
  const origin = header(r.headers, "Origin")
  return (site === "" || site === "same-origin") && (origin === "" || origin === "http://" + r.host)
}

/** The CSRF rule for a local session's UI calls: SameOrigin's, with this request's own loopback origin. */
export const localSameOrigin = (r: AuthRequest): boolean =>
  header(r.headers, "X-Localbase-Ui") === "1" &&
  localOrigin(r) &&
  (r.method === "GET" || header(r.headers, "Origin") !== "")

/** localSameOrigin for a GET event stream, which cannot add a header. */
export const localSameOriginStream = (r: AuthRequest): boolean => r.method === "GET" && localOrigin(r)

/** The check on the redeem form's POST. */
export const localFormOK = (r: AuthRequest): boolean => formOK(r, "http://" + r.host)

/** The redeem form's one field, if it is a well-formed token. */
export const readLocalToken = (r: AuthRequest): Effect.Effect<string | undefined> =>
  Effect.map(readForm(r, 256, "token"), (t) => (t !== undefined && MAGIC_TOKEN.test(t) ? t : undefined))

/** Names a token in logs: never the token. */
export const localLinkId = (token: string): string => hashToken(token).slice(0, 8)

/** Creates a link and returns its token, replacing any unused one. Only the token's hash is stored. */
export const issueLocalLink = Effect.fn("auth.issueLocalLink")(function* (sql: Sql) {
  const token = randomToken(32)
  const t = Date.now()
  yield* transaction(
    sql,
    "auth.IssueLocalLink",
    Effect.gen(function* () {
      yield* exec(sql, `DELETE FROM local_login_links`)
      yield* exec(
        sql,
        `INSERT INTO local_login_links (token_hash, created_at, expires_at) VALUES (?, ?, ?)`,
        hashToken(token),
        t,
        t + LOCAL_LINK_TTL_MS
      )
    })
  )
  return token
})

/**
 * Spends a token. A wrong, used or expired one is false, all alike. There is at most one live link, so
 * the comparison is in constant time against it, and the delete is what makes a double submit win only
 * once.
 */
export const consumeLocalLink = Effect.fn("auth.consumeLocalLink")(function* (sql: Sql, token: string) {
  const row = (yield* query(sql, `SELECT token_hash FROM local_login_links LIMIT 1`))[0]
  if (row === undefined) return false
  const stored = yield* scanString(row, "token_hash")
  const a = Buffer.from(stored)
  const b = Buffer.from(hashToken(token))
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false
  const n = yield* exec(
    sql,
    `DELETE FROM local_login_links WHERE token_hash = ? AND expires_at > ?`,
    stored,
    Date.now()
  )
  return n === 1
})

/** A session's public record: never its token. */
export interface LocalSession {
  readonly id: string
  readonly createdAt: number
  readonly lastSeenAt: number
  readonly expiresAt: number
}

/** Stores a session and returns its cookie token and id, ending the least recently used beyond MAX_LOCAL_SESSIONS. */
export const createLocalSession = Effect.fn("auth.createLocalSession")(function* (db: Db) {
  const t = Date.now()
  // The prefix keeps a leading '-' out of an id someone will type or paste.
  const token = randomToken(32)
  const id = "ls_" + randomToken(9)
  // Tidying only: an expired row is refused when read, whether or not this removes it.
  yield* exec(db.sql, `DELETE FROM local_sessions WHERE idle_expires_at <= ? OR absolute_expires_at <= ?`, t, t).pipe(
    Effect.catch((e) => db.writeFailed("session-tidy", e))
  )
  yield* exec(
    db.sql,
    `INSERT INTO local_sessions (id, token_hash, created_at, last_seen_at, idle_expires_at, absolute_expires_at)
		VALUES (?, ?, ?, ?, ?, ?)`,
    id,
    hashToken(token),
    t,
    t,
    t + LOCAL_IDLE_TTL_MS,
    t + LOCAL_ABSOLUTE_TTL_MS
  )
  yield* exec(
    db.sql,
    `DELETE FROM local_sessions WHERE id NOT IN
		(SELECT id FROM local_sessions ORDER BY last_seen_at DESC, created_at DESC, id LIMIT ?)`,
    MAX_LOCAL_SESSIONS
  )
  return { token, id }
})

/**
 * The live session for a cookie token, moving its idle expiry at most every SESSION_TOUCH_EVERY_MS;
 * never past its absolute expiry.
 */
export const findLocalSession = Effect.fn("auth.findLocalSession")(function* (db: Db, token: string) {
  const h = hashToken(token)
  const t = Date.now()
  const row = (yield* query(
    db.sql,
    `SELECT id, created_at, last_seen_at, idle_expires_at, absolute_expires_at FROM local_sessions
		WHERE token_hash = ?`,
    h
  ))[0]
  if (row === undefined) return undefined
  const id = yield* scanString(row, "id", 0)
  const createdAt = yield* scanInt(row, "created_at", 1)
  let lastSeenAt = yield* scanInt(row, "last_seen_at", 2)
  let idle = yield* scanInt(row, "idle_expires_at", 3)
  const abs = yield* scanInt(row, "absolute_expires_at", 4)
  if (idle <= t || abs <= t) {
    // The session is refused either way; this only tidies the row.
    yield* exec(db.sql, `DELETE FROM local_sessions WHERE token_hash = ?`, h).pipe(
      Effect.catch((e) => db.writeFailed("session-tidy", e))
    )
    return undefined
  }
  if (t - lastSeenAt >= SESSION_TOUCH_EVERY_MS) {
    // A failed touch only makes the idle limit come sooner: it fails closed.
    yield* exec(
      db.sql,
      `UPDATE local_sessions SET last_seen_at = ?, idle_expires_at = ? WHERE token_hash = ?`,
      t,
      t + LOCAL_IDLE_TTL_MS,
      h
    ).pipe(Effect.catch((e) => db.writeFailed("session-touch", e)))
    lastSeenAt = t
    idle = t + LOCAL_IDLE_TTL_MS
  }
  const s: LocalSession = { id, createdAt, lastSeenAt, expiresAt: Math.min(idle, abs) }
  return s
})

/** Signs a cookie token out. A failure leaves that session valid until it expires, so the caller must hear about it. */
export const deleteLocalSession = (sql: Sql, token: string) =>
  Effect.asVoid(exec(sql, `DELETE FROM local_sessions WHERE token_hash = ?`, hashToken(token)))

/** Live sessions, most recently used first. */
export const listLocalSessions = Effect.fn("auth.listLocalSessions")(function* (sql: Sql) {
  const t = Date.now()
  const rows = yield* query(
    sql,
    `SELECT id, created_at, last_seen_at, MIN(idle_expires_at, absolute_expires_at) AS expires_at FROM local_sessions
		WHERE idle_expires_at > ? AND absolute_expires_at > ? ORDER BY last_seen_at DESC, created_at DESC, id`,
    t,
    t
  )
  const out: Array<LocalSession> = []
  for (const r of rows)
    out.push({
      id: yield* scanString(r, "id", 0),
      createdAt: yield* scanInt(r, "created_at", 1),
      lastSeenAt: yield* scanInt(r, "last_seen_at", 2),
      expiresAt: yield* scanInt(r, "expires_at", 3)
    })
  return out
})

/** Ends one session by id: whether it existed. */
export const revokeLocalSession = (sql: Sql, id: string) =>
  Effect.map(exec(sql, `DELETE FROM local_sessions WHERE id = ?`, id), (n) => n > 0)

/** Ends every local session and unused link: how many sessions. */
export const revokeAllLocal = Effect.fn("auth.revokeAllLocal")(function* (sql: Sql) {
  yield* exec(sql, `DELETE FROM local_login_links`)
  return yield* exec(sql, `DELETE FROM local_sessions`)
})

/** Ends every browser session, local or through a provider, and every unused local link: how many sessions. */
export const revokeAllSessions = Effect.fn("auth.revokeAllSessions")(function* (sql: Sql) {
  const browser = yield* exec(sql, `DELETE FROM auth_browser_sessions`)
  return browser + (yield* revokeAllLocal(sql))
})

/**
 * Host-only and not Secure: Safari rejects a Secure cookie on http://127.0.0.1, and plain HTTP on
 * loopback does not leave the machine.
 */
export const localSessionCookie = (token: string): SetCookie => ({
  name: LOCAL_COOKIE,
  value: token,
  path: "/",
  maxAge: LOCAL_ABSOLUTE_TTL_MS / 1000,
  httpOnly: true,
  secure: false,
  sameSite: "Strict"
})

export const clearLocalSessionCookie = (): SetCookie => ({ ...localSessionCookie(""), maxAge: -1 })

/** The request's one session cookie. */
export const localCookieToken = (r: AuthRequest): string => cookie(r, LOCAL_COOKIE)
