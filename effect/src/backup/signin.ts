// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Who could sign in after a restore, set against the root being replaced (internal/backup/signin.go). */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { loadAccess, type Registration } from "../auth/access.ts"
import { canonical } from "../auth/auth.ts"
import { loadEmail } from "../auth/email.ts"
import * as J from "../models/gojson.ts"
import { nullText, rows, tablesExist, text, withReadOnly } from "./db.ts"
import type { Options } from "./options.ts"

// How a line compares with the root being replaced. Empty means it's the same, or there's nothing to
// compare it with.
/** the root has something else, in thisRoot */
export const AGAINST_DIFFERS = "differs"
/** the root has none */
export const AGAINST_NEW = "new"
/** the root's can't be read, which says nothing about what it has */
export const AGAINST_UNREADABLE = "unreadable"
/** the root has it and the backup doesn't */
export const AGAINST_GONE = "gone"

/**
 * Line is one thing a restore would decide, and what the root being replaced has instead. value comes
 * first because it's the fact. named is what the backup calls it, which is only the file's word.
 */
export interface Line {
  value: string
  named: string
  thisRoot: string
  against: string
}

export const line = (l: Partial<Line> & { readonly value: string }): Line => ({
  named: "",
  thisRoot: "",
  against: "",
  ...l
})

/** The line as it reads in a report. has is the word for what the root does with its own value. */
export const lineText = (l: Line, has: string): string => {
  const notes: Array<string> = []
  if (l.named !== "") notes.push("this file names it " + l.named)
  switch (l.against) {
    case AGAINST_DIFFERS:
      notes.push("this root " + has + " " + l.thisRoot)
      break
    case AGAINST_NEW:
      notes.push("new to this root")
      break
    case AGAINST_UNREADABLE:
      notes.push("this root's can't be read")
      break
  }
  return notes.length === 0 ? l.value : l.value + " (" + notes.join("; ") + ")"
}

/**
 * Who could sign in after a restore, and what they would get, in the values that decide it. It holds no
 * client id, username, password or header value.
 */
export interface SignIn {
  who: Array<Line>
  /** What the root being replaced lets people sign in with, and the backup doesn't. */
  goes: Array<Line>
  /** What anyone who signs in gets, with no role. An empty value means nothing. */
  everyone: Line
  /** What the file would give everyone, which a policy holds back for now. */
  ifPolicyRemoved: string
  origin: Line | undefined
  mail: Line | undefined
}

/** Prints last, just before the question, where it can't be missed in a long report. */
export const SIGN_IN_CHANGED_CAUTION = `This changes who can sign in on this root. See "Who can sign in" above.`
/** For when nothing differs that can be read, and something can't be. */
export const SIGN_IN_UNKNOWN_CAUTION = `This may change who can sign in on this root, since part of it can't be read. See "Who can sign in" above.`

/** What a root's files and database say. A failed read is kept beside the value, never taken for none. */
export interface SignInValues {
  ways: Array<Line>
  everyone: ReadonlyArray<string>
  ifRemoved: ReadonlyArray<string>
  origin: string
  mail: string
  accessErr: unknown
  mailErr: unknown
  policyErr: unknown
}

const wayOf = (r: Registration): Line => {
  const named = r.kind + ":" + r.id
  switch (r.kind) {
    case "oidc":
      return line({ value: r.issuer, named })
    case "github-oauth":
      return line({ value: "GitHub accounts", named })
    case "magic-link":
      return line({ value: "Invited people, with a link sent by email", named })
  }
  return line({ value: "A sign-in provider of a kind this version doesn't name", named })
}

/**
 * readEveryone says whether there's an access policy, and what it gives anyone who signs in. It reads only
 * the tables that decide that, as loadPolicy does, since that also reads tables a root last opened by an
 * older version doesn't have yet.
 */
export const readEveryone = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const none = { policy: false, everyone: J.nil<string>() }
    if (!(yield* tablesExist(sql, "auth_settings", "auth_roles", "auth_role_permissions"))) return none
    const r = yield* rows(sql, `SELECT default_role_id FROM auth_settings WHERE id = 'default'`)
    if (r.length === 0) return none
    const defaultRole = nullText(r[0]?.[0])
    if (defaultRole === undefined) return { policy: true, everyone: J.nil<string>() }
    const perms = yield* rows(
      sql,
      `SELECT p.permission FROM auth_role_permissions p JOIN auth_roles r ON r.id = p.role_id WHERE r.id = ?`,
      [defaultRole]
    )
    return { policy: true, everyone: canonical(perms.map((p) => text(p[0]))) as ReadonlyArray<string> }
  })

/**
 * readSignIn reads what decides who can sign in. Each read fails on its own. With no database, the caller
 * has its own reason why and sets policyErr.
 */
export const readSignIn = (dir: string, sql: SqlClient.SqlClient | undefined): Effect.Effect<SignInValues> =>
  Effect.gen(function* () {
    const v: SignInValues = {
      ways: [],
      everyone: J.NIL,
      ifRemoved: J.NIL,
      origin: "",
      mail: "",
      accessErr: undefined,
      mailErr: undefined,
      policyErr: undefined
    }
    const a = yield* Effect.result(loadAccess(dir))
    const access = a._tag === "Success" ? a.success : undefined
    if (a._tag === "Failure") v.accessErr = a.failure
    if (access !== undefined) {
      v.origin = access.origin
      if (access.provider.kind === "cloudflare-access") {
        v.ways.push(
          line({
            value: `Cloudflare Access team ${access.provider.teamDomain}, audience ${access.provider.audience}`,
            named: access.provider.kind
          })
        )
      }
      for (const r of access.provider.registrations) v.ways.push(wayOf(r))
    }
    const e = yield* Effect.result(loadEmail(dir))
    if (e._tag === "Failure") v.mailErr = e.failure
    else if (e.success !== undefined) v.mail = `${e.success.host}:${e.success.port}`
    let policy = false
    let fromPolicy: ReadonlyArray<string> = J.NIL
    if (sql !== undefined) {
      const p = yield* Effect.result(readEveryone(sql))
      if (p._tag === "Failure") v.policyErr = p.failure
      else ({ policy, everyone: fromPolicy } = p.success)
    }
    if (!policy && access !== undefined) v.everyone = access.permissions
    else if (policy) {
      if (access !== undefined) v.ifRemoved = access.permissions
      v.everyone = fromPolicy
    }
    return v
  })

const byBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b))

/** A list of permissions sorted, once each, joined with commas. */
export const joined = (perms: ReadonlyArray<string>): string => [...new Set(perms)].sort(byBytes).join(", ")

/**
 * signInReport is what the backup says, set against what the root being replaced says. With no root to
 * compare, there's nothing to set it against, and live is undefined.
 */
export const signInReport = (
  backed: SignInValues,
  live: SignInValues | undefined
): { readonly signIn: SignIn; readonly caution: string } => {
  const s: SignIn = {
    who: backed.ways.map((w) => ({ ...w })),
    goes: [],
    everyone: line({ value: joined(backed.everyone) }),
    ifPolicyRemoved: joined(backed.ifRemoved),
    origin: backed.origin !== "" ? line({ value: backed.origin }) : undefined,
    mail: backed.mail !== "" ? line({ value: backed.mail }) : undefined
  }
  if (live === undefined) return { signIn: s, caution: "" }
  let changed = false
  let unknown = false
  const note = (l: Line, against: string, thisRoot: string) => {
    l.against = against
    l.thisRoot = thisRoot
    if (against === AGAINST_UNREADABLE) unknown = true
    else changed = true
  }
  for (const way of s.who) {
    const j = live.ways.find((w) => w.named === way.named)
    if (live.accessErr !== undefined) note(way, AGAINST_UNREADABLE, "")
    else if (j === undefined) note(way, AGAINST_NEW, "")
    else if (j.value !== way.value) note(way, AGAINST_DIFFERS, j.value)
  }
  for (const w of live.ways) {
    if (!s.who.some((l) => l.named === w.named)) {
      s.goes.push(w)
      changed = true
    }
  }
  // Who everyone is depends on the policy, and without one on the access file.
  const thisRoot = joined(live.everyone)
  if (live.policyErr !== undefined || live.accessErr !== undefined) note(s.everyone, AGAINST_UNREADABLE, "")
  else if (thisRoot === s.everyone.value) {
    // the same
  } else if (thisRoot === "") note(s.everyone, AGAINST_DIFFERS, "nothing")
  else note(s.everyone, AGAINST_DIFFERS, thisRoot)
  const compareValue = (mine: Line | undefined, theirs: string, readErr: unknown): Line | undefined => {
    if (mine === undefined && (theirs !== "" || readErr !== undefined)) mine = line({ value: "none" })
    if (mine === undefined) return mine
    if (readErr !== undefined) note(mine, AGAINST_UNREADABLE, "")
    else if (theirs === "") note(mine, AGAINST_NEW, "")
    else if (theirs !== mine.value) note(mine, AGAINST_DIFFERS, theirs)
    return mine
  }
  s.origin = compareValue(s.origin, live.origin, live.accessErr)
  s.mail = compareValue(s.mail, live.mail, live.mailErr)
  if (changed) return { signIn: s, caution: SIGN_IN_CHANGED_CAUTION }
  if (unknown) return { signIn: s, caution: SIGN_IN_UNKNOWN_CAUTION }
  return { signIn: s, caution: "" }
}

/**
 * liveSignIn reads the root being replaced. It only reads: that root may well be replaced because
 * something in it is broken, and that has to show as unread, not as having none.
 */
export const liveSignIn = (target: string, liveDB: string, liveErr: unknown, o: Options): Effect.Effect<SignInValues> =>
  Effect.gen(function* () {
    if (liveErr !== undefined) {
      const v = yield* readSignIn(target, undefined)
      v.policyErr = liveErr
      return v
    }
    const r = yield* Effect.result(withReadOnly(liveDB, o, ({ sql }) => readSignIn(target, sql)))
    if (r._tag === "Success") return r.success
    const v = yield* readSignIn(target, undefined)
    v.policyErr = r.failure
    return v
  })
