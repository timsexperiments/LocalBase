// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Every role, what it gives and who has it, set against the root being replaced (internal/backup/grants.go). */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { rows, tableExists, tablesExist, text, withReadOnly } from "./db.ts"
import type { Options } from "./options.ts"
import { AGAINST_DIFFERS, AGAINST_GONE, AGAINST_NEW, AGAINST_UNREADABLE, joined, type Line, line } from "./signin.ts"

/**
 * Grant is one role: what it gives, and who has it. A count of bindings wouldn't show a file adding
 * someone to a strong role, so this names them.
 */
export interface Grant {
  role: string
  /** The role's permissions, set against what this root's role of that name gives. */
  gives: Line
  /** Everyone who signs in through a provider has this role. */
  default: boolean
  /** Everyone else the role reaches, those new to this root or losing the role first. */
  who: Array<Line>
}

/** Prints last, with the one about who can sign in. */
export const GRANTS_CHANGED_CAUTION = `This changes who has a role on this root. See "What each role gives" above.`
/** For when the root's roles can't be read, so what changes isn't known. */
export const GRANTS_UNKNOWN_CAUTION = `This may change who has a role on this root, since its roles can't be read. See "What each role gives" above.`

const byBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b))

/**
 * readGrants reads every role and who has it, from any database. A person counts only while they're
 * active or invited, since a role does nothing for anyone else. The text of each line is what's compared,
 * so the same person reached two ways shows as two lines, and the same way twice as one. A table this
 * database doesn't have is one with no rows in it.
 */
export const readGrants = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const roles = new Map<string, { name: string; perms: Array<string>; who: Set<string> }>()
    const each = (tables: ReadonlyArray<string>, query: string, f: (v: ReadonlyArray<string>) => void) =>
      Effect.gen(function* () {
        if (!(yield* tablesExist(sql, ...tables))) return
        for (const r of yield* rows(sql, query)) f(r.map(text))
      })
    yield* each(["auth_roles"], `SELECT id, name FROM auth_roles`, (v) =>
      roles.set(v[0] ?? "", { name: v[1] ?? "", perms: [], who: new Set() })
    )
    yield* each(["auth_role_permissions"], `SELECT role_id, permission FROM auth_role_permissions`, (v) =>
      roles.get(v[0] ?? "")?.perms.push(v[1] ?? "")
    )
    const add = (roleId: string, l: string) => roles.get(roleId)?.who.add(l)
    const through = (issuer: string) =>
      issuer === "" ? ", once a sign-in provider is chosen" : ", signing in through " + issuer
    // Which provider an address or an invitation belongs to is in tables of Go's own. Without them, it's
    // none yet, and the person is still there.
    let bindingIssuers = "go_binding_issuers"
    let invitationIssuers = "go_invitation_issuers"
    if (!(yield* tableExists(sql, bindingIssuers))) {
      bindingIssuers = `(SELECT '' AS kind, '' AS role_id, '' AS value, '' AS issuer WHERE 0)`
    }
    if (!(yield* tableExists(sql, invitationIssuers))) {
      invitationIssuers = `(SELECT '' AS user_id, '' AS issuer WHERE 0)`
    }
    const queries: ReadonlyArray<{
      readonly tables: ReadonlyArray<string>
      readonly query: string
      readonly line: (v: ReadonlyArray<string>) => string
    }> = [
      {
        tables: ["auth_subject_role_bindings"],
        query: `SELECT role_id, subject, issuer FROM auth_subject_role_bindings`,
        line: (v) => "subject " + v[1] + " at " + v[2]
      },
      {
        tables: ["auth_email_role_bindings"],
        query: `SELECT b.role_id, b.email, i.issuer FROM auth_email_role_bindings b
			LEFT JOIN ${bindingIssuers} i ON i.kind = 'email' AND i.role_id = b.role_id AND i.value = b.email`,
        line: (v) => (v[1] ?? "") + through(v[2] ?? "")
      },
      {
        tables: ["auth_domain_role_bindings"],
        query: `SELECT b.role_id, b.domain, i.issuer FROM auth_domain_role_bindings b
			LEFT JOIN ${bindingIssuers} i ON i.kind = 'email-domain' AND i.role_id = b.role_id AND i.value = b.domain`,
        line: (v) => "anyone at " + v[1] + through(v[2] ?? "")
      },
      {
        tables: ["auth_user_roles", "auth_users", "auth_identities"],
        query: `SELECT ur.role_id, a.subject, a.issuer FROM auth_user_roles ur JOIN auth_users u ON u.id = ur.user_id
			JOIN auth_identities a ON a.user_id = u.id WHERE u.status IN ('active', 'pending')`,
        line: (v) => "subject " + v[1] + " at " + v[2]
      },
      {
        tables: ["auth_user_roles", "auth_users", "auth_user_emails", "auth_identities"],
        query: `SELECT ur.role_id, e.email, i.issuer FROM auth_user_roles ur JOIN auth_users u ON u.id = ur.user_id
			JOIN auth_user_emails e ON e.user_id = u.id LEFT JOIN ${invitationIssuers} i ON i.user_id = u.id
			WHERE u.status IN ('active', 'pending') AND NOT EXISTS (SELECT 1 FROM auth_identities a WHERE a.user_id = u.id)`,
        line: (v) => (v[1] ?? "") + ", invited" + through(v[2] ?? "")
      }
    ]
    for (const q of queries) yield* each(q.tables, q.query, (v) => add(v[0] ?? "", q.line(v)))
    let defaultRole = ""
    yield* each(["auth_settings"], `SELECT default_role_id FROM auth_settings WHERE id = 'default'`, (v) => {
      defaultRole = v[0] ?? ""
    })
    const out: Array<Grant> = []
    for (const [id, r] of roles) {
      out.push({
        role: r.name,
        gives: line({ value: joined(r.perms) }),
        default: id === defaultRole,
        who: [...r.who].sort(byBytes).map((value) => line({ value }))
      })
    }
    return out.sort((a, b) => byBytes(a.role, b.role))
  })

/** liveGrants reads the root being replaced, and only reads. */
export const liveGrants = (liveDB: string, liveErr: unknown, o: Options) =>
  liveErr !== undefined ? Effect.fail(liveErr) : withReadOnly(liveDB, o, ({ sql }) => readGrants(sql))

/**
 * compareGrants sets grants against what the root being replaced has. It returns the roles that root has
 * and they don't, and says whether anything differs. Whoever is new to a role or losing it goes first in
 * its list, so that nothing can bury them. grants are changed in place.
 */
export const compareGrants = (
  grants: Array<Grant>,
  live: ReadonlyArray<Grant>,
  liveErr: unknown
): { readonly gone: Array<Grant>; readonly changed: boolean } => {
  let changed = false
  for (const g of grants) {
    if (liveErr !== undefined) {
      g.gives.against = AGAINST_UNREADABLE
      changed = true
      continue
    }
    const l = live.find((x) => x.role === g.role)
    if (l === undefined) {
      g.gives.against = AGAINST_NEW
      changed = true
      for (const w of g.who) w.against = AGAINST_NEW
      continue
    }
    if (l.gives.value !== g.gives.value) {
      g.gives.against = AGAINST_DIFFERS
      g.gives.thisRoot = l.gives.value === "" ? "nothing" : l.gives.value
      changed = true
    }
    for (const w of g.who) {
      if (!l.who.some((x) => x.value === w.value)) {
        w.against = AGAINST_NEW
        changed = true
      }
    }
    for (const x of l.who) {
      if (!g.who.some((w) => w.value === x.value)) {
        g.who.push(line({ value: x.value, against: AGAINST_GONE }))
        changed = true
      }
    }
    // A stable sort: those marked first, each group in its order.
    g.who = [...g.who.filter((w) => w.against !== ""), ...g.who.filter((w) => w.against === "")]
  }
  if (liveErr !== undefined) return { gone: [], changed }
  const gone: Array<Grant> = []
  for (const l of live) {
    if (grants.some((g) => g.role === l.role)) continue
    gone.push({
      role: l.role,
      gives: line({ value: l.gives.value }),
      default: false,
      who: l.who.map((w) => line({ value: w.value, against: AGAINST_GONE }))
    })
    changed = true
  }
  return { gone, changed }
}
