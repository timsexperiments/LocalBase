// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Setting a backup's keys and users against the root being replaced.
 * These reads are of the root being replaced, where a failure must not look like finding nothing, which
 * would bring a revoked key back.
 */
import { compareBytes } from "../shared/order.ts"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { DEFAULT_KEY_SCOPES } from "../auth/auth.ts"
import { type KeyMakers, keyMakers, recordKeyMaker } from "../store/keyMakers.ts"
import * as Store from "../store/store.ts"
import { exec, isBusy, nullText, openReadOnly, retryBusy, rows, text, withConn } from "./db.ts"
import { messageOf, refuse, wrap } from "./errors.ts"
import { returningBindings } from "./issuers.ts"
import { type Options, targetReadDone } from "./options.ts"
import { readableDatabase } from "./secrets.ts"
import type { KeyChange, Report } from "./report.ts"

/**
 * What a restore compares of a key: everything that decides what it can do, including the hash of its
 * secret.
 */
export interface ComparedKey {
  readonly name: string
  readonly prefix: string
  readonly hash: string
  readonly rotated: string
  readonly scopes: string
  readonly expires: string | undefined
  readonly revoked: string | undefined
}

/** Reads every key from any database, so whatever else needs to compare keys reads the same facts. */
export const readComparedKeys = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const out = new Map<string, ComparedKey>()
    for (const r of yield* rows(
      sql,
      `SELECT id, name, prefix, key_hash, scopes, last_rotated_at, expires_at, revoked_at FROM api_keys`
    )) {
      out.set(text(r[0]), {
        name: text(r[1]),
        prefix: text(r[2]),
        hash: text(r[3]),
        scopes: text(r[4]),
        rotated: text(r[5]),
        expires: nullText(r[6]),
        revoked: nullText(r[7])
      })
    }
    return out
  })

export const sameKey = (a: ComparedKey, b: ComparedKey): boolean =>
  a.name === b.name &&
  a.prefix === b.prefix &&
  a.hash === b.hash &&
  a.rotated === b.rotated &&
  a.scopes === b.scopes &&
  a.expires === b.expires &&
  a.revoked === b.revoked

// How a key revoked on this root, and not in the backup, differs. On the list of keys that stay as they
// are, "revoked" is what stays true. On the list of keys going back it's what changes.
const REVOKED_HERE = "revoked"
const REVOKED_AND_BACK = "revoked on this root, and would work again"

/** How a backup's copy of a key differs from the one on the root, in words. */
export const differences = (k: ComparedKey, backed: ComparedKey): Array<string> => {
  const why: Array<string> = []
  if (k.revoked !== undefined && backed.revoked === undefined) why.push(REVOKED_HERE)
  if (k.revoked === undefined && backed.revoked !== undefined) why.push("revoked in this backup and not on this root")
  if (k.hash !== backed.hash || k.prefix !== backed.prefix || k.rotated !== backed.rotated) why.push("rotated")
  if (k.scopes !== backed.scopes) why.push("permissions changed")
  if (k.expires !== backed.expires) why.push("expiry changed")
  if (k.name !== backed.name) why.push("renamed")
  return why
}

/** How a key named to come back differs. Revoked is always first, when it's there. */
export const broughtBackWords = (why: ReadonlyArray<string>): string => {
  const words = [...why]
  if (words[0] === REVOKED_HERE) words[0] = REVOKED_AND_BACK
  return words.join(", ")
}

/** A key's permissions. A list that doesn't read is shown as it stands, which is also more than making requests. */
export const scopeList = (k: ComparedKey): Array<string> => {
  const raw = k.scopes
  try {
    const v: unknown = JSON.parse(raw)
    if (v === null) return []
    if (Array.isArray(v) && v.every((s) => typeof s === "string" || s === null)) return v.map((s) => s ?? "")
  } catch {
    // shown as it stands
  }
  return [raw]
}

/**
 * What a key may do beyond what a new key gets. Anything else counts, so a permission added later, or one
 * only a file has heard of, is treated as the stronger kind.
 */
export const beyondRequests = (k: ComparedKey): Array<string> =>
  scopeList(k)
    .filter((s) => !DEFAULT_KEY_SCOPES.includes(s))
    .sort(compareBytes)

/** What the report says a list of permissions comes to. */
export const permissions = (scopes: ReadonlyArray<string>): string =>
  scopes.length === 0 ? "no permissions" : scopes.join(", ")

/** Keeps a key that can do more than make requests out of a restore, unless it's named. */
const holdBack = (
  staged: SqlClient.SqlClient,
  id: string,
  k: ComparedKey,
  beyond: ReadonlyArray<string>,
  named: ReadonlySet<string>,
  used: Set<string>,
  rep: Report
) =>
  Effect.gen(function* () {
    if (named.has(id)) {
      used.add(id)
      rep.keysBroughtBack.push({ id, name: k.name, why: "can do " + permissions(beyond) })
      return
    }
    yield* exec(staged, `DELETE FROM api_keys WHERE id = ?`, [id])
    rep.keysHeldBack.push({ id, name: k.name, why: permissions(beyond) })
  })

/** Refuses a name that did nothing. It may be a mistyped id, with the real key left on its current secret. */
const checkKeyNames = (bringBack: ReadonlyArray<string>, used: ReadonlySet<string>) =>
  Effect.gen(function* () {
    for (const id of bringBack) {
      if (!used.has(id)) {
        return yield* refuse(
          "--bring-back-key %s: there's nothing to bring back. Either this backup doesn't hold that key, or it would change nothing here.",
          id
        )
      }
    }
  })

/**
 * For a restore with no keys of a root's to set a backup's against: a new root, a root with
 * no keys, or one that can't be read. An ordinary key comes, since getting its clients back is what a
 * backup is for. A key that can do more doesn't, since this is just where a file would bring in an
 * administrator's key unnoticed.
 */
export const holdBackKeys = (staged: SqlClient.SqlClient, rep: Report, bringBack: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const backed = yield* readComparedKeys(staged)
    const named = new Set(bringBack)
    const used = new Set<string>()
    for (const [id, k] of backed) {
      if (k.revoked !== undefined) continue // A revoked key does nothing, here or not.
      const beyond = beyondRequests(k)
      if (beyond.length > 0) yield* holdBack(staged, id, k, beyond, named, used, rep)
    }
    yield* checkKeyNames(bringBack, used)
  })

/** Lists every key that would work, with what it may do, by the gateway's own reading. */
export const activeKeys = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const keys = yield* Store.listAPIKeys(sql).pipe(
      Effect.mapError((e) => refuse("The API keys in this backup can't be read: %v", e))
    )
    const now = Date.now()
    const out: Array<KeyChange> = keys
      .filter((k) => Store.keyActive(k, now))
      .map((k) => ({ id: k.id, name: k.name, why: permissions(k.scopes) }))
    return sortKeys(out)
  })

export const sortKeys = <A extends { readonly id: string }>(keys: Array<A>): Array<A> =>
  keys.sort((a, b) => compareBytes(a.id, b.id))

export interface ComparedUser {
  readonly status: string
  readonly email: string
}

export const readComparedUsers = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const out = new Map<string, ComparedUser>()
    const query = `SELECT u.id, u.status, COALESCE(e.email, '') FROM auth_users u LEFT JOIN auth_user_emails e ON e.user_id = u.id`
    for (const r of yield* rows(sql, query)) out.set(text(r[0]), { status: text(r[1]), email: text(r[2]) })
    return out
  })

/**
 * Keeps the keys of the root being replaced as they are, and says so. Restoring must not revive a key someone
 * revoked or rotated because it leaked, and a file mustn't add one to a root that has its own. Keys named in
 * bringBack take the backup's version, and the report names them. It says whether every key could be
 * compared.
 */
export const compareWithTarget = (
  staged: SqlClient.SqlClient,
  targetDB: string,
  liveErr: unknown,
  rep: Report,
  bringBack: ReadonlyArray<string>,
  o: Options
) =>
  Effect.gen(function* () {
    // A root is often replaced because its database is broken, so this can't refuse, but it says so.
    let err: unknown = liveErr
    if (err === undefined) {
      const r = yield* Effect.result(retryBusy(readableDatabase(targetDB, o), o))
      if (r._tag === "Failure") err = r.failure
    }
    if (err !== undefined && isBusy(err)) return yield* wrap("reading this root's database")(err)
    if (err !== undefined) {
      yield* holdBackKeys(staged, rep, bringBack)
      rep.cautions.push(
        `The database on this root can't be read (${messageOf(err)}), so nothing could be compared with it. Any key revoked or rotated since this backup was made works again here, and anyone removed comes back. Check them afterwards: local-base keys list`
      )
      return false
    }
    targetReadDone(o)
    return yield* withConn(openReadOnly(targetDB, o), ({ sql: cur }) =>
      Effect.gen(function* () {
        const now = yield* readComparedKeys(cur)
        const compared = yield* compareKeys(staged, now, yield* keyMakers(cur), rep, bringBack)
        rep.returningBindings = yield* returningBindings(staged, cur)
        const usersNow = yield* readComparedUsers(cur)
        const usersBacked = yield* readComparedUsers(staged)
        // An id survives within one root's lineage. The address is the fallback.
        const byEmail = new Map<string, ComparedUser>()
        for (const u of usersNow.values()) if (u.email !== "") byEmail.set(u.email, u)
        for (const [id, u] of usersBacked) {
          const was = usersNow.get(id) ?? (u.email !== "" ? byEmail.get(u.email) : undefined)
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
        yield* dropUnlinked(staged, cur, usersNow)
        return compared
      })
    )
  })

/** An account this root no longer links to a person must not come back as theirs. */
const dropUnlinked = (
  staged: SqlClient.SqlClient,
  cur: SqlClient.SqlClient,
  usersNow: ReadonlyMap<string, ComparedUser>
) =>
  Effect.gen(function* () {
    const linked = `SELECT issuer, subject, user_id FROM auth_identities`
    const now = new Set((yield* rows(cur, linked)).map((r) => JSON.stringify(r.map(text))))
    for (const r of yield* rows(staged, linked)) {
      const [issuer = "", subject = "", user = ""] = r.map(text)
      if (!usersNow.has(user) || now.has(JSON.stringify([issuer, subject, user]))) continue
      yield* exec(staged, `DELETE FROM auth_identities WHERE issuer = ? AND subject = ?`, [issuer, subject])
    }
  })

/**
 * Sets the backup's keys against the root's, and says whether there was anything to set them against: a
 * root with no keys has not, as a new root hasn't.
 */
const compareKeys = (
  staged: SqlClient.SqlClient,
  now: ReadonlyMap<string, ComparedKey>,
  makers: ReadonlyMap<string, KeyMakers>,
  rep: Report,
  bringBack: ReadonlyArray<string>
) =>
  Effect.gen(function* () {
    if (now.size === 0) {
      yield* holdBackKeys(staged, rep, bringBack)
      return false
    }
    const backed = yield* readComparedKeys(staged)
    const named = new Set(bringBack)
    const used = new Set<string>()
    for (const [id, k] of backed) {
      const was = now.get(id)
      if (was === undefined) {
        if (k.revoked !== undefined) continue // A revoked key does nothing, here or not.
        if (named.has(id)) {
          used.add(id)
          rep.keysBroughtBack.push({ id, name: k.name, why: "this root doesn't have it" })
        } else {
          yield* exec(staged, `DELETE FROM api_keys WHERE id = ?`, [id])
          rep.keysLeftOut.push({ id, name: k.name, why: permissions(scopeList(k)) })
        }
        continue
      }
      const why = differences(was, k)
      if (why.length === 0 || !named.has(id)) {
        yield* exec(staged, `DELETE FROM api_key_makers WHERE key_id = ?`, [id])
        const { made, rotated } = makers.get(id) ?? {}
        if (made !== undefined) yield* recordKeyMaker(staged, id, "made", made)
        if (rotated !== undefined) yield* recordKeyMaker(staged, id, "rotated", rotated)
      }
      if (why.length === 0) continue
      if (named.has(id)) {
        used.add(id)
        rep.keysBroughtBack.push({ id, name: k.name, why: broughtBackWords(why) })
        continue
      }
      // What the root has wins, whole, so a key can't come back partly.
      yield* exec(
        staged,
        `UPDATE api_keys SET name = ?, prefix = ?, key_hash = ?, scopes = ?, last_rotated_at = ?, expires_at = ?, revoked_at = ? WHERE id = ?`,
        [was.name, was.prefix, was.hash, was.scopes, was.rotated, was.expires ?? null, was.revoked ?? null, id]
      )
      rep.keysKept.push({ id, name: was.name, why: why.join(", ") })
      if (was.revoked !== undefined && k.revoked === undefined) rep.revocationsKept++
    }
    yield* checkKeyNames(bringBack, used)
    for (const [id, k] of now) {
      if (!backed.has(id) && k.revoked === undefined) rep.keysLost.push({ id, name: k.name, why: "" })
    }
    return true
  })
