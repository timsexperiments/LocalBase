// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A binding gives a person a role, and it names the sign-in provider that vouches for them. So what a
 * backup holds decides who gets which role, and it is reported per provider (internal/backup/issuers.go).
 */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { join } from "node:path"
import { type BrowserAccess, loadAccess } from "../auth/access.ts"
import { countUnbound, issuersOf } from "../auth/issuers.ts"
import { validIssuer } from "../auth/urls.ts"
import * as J from "../models/gojson.ts"
import { count, rows, tableExists, text, withReadOnly } from "./db.ts"
import { refuse } from "./errors.ts"
import type { IssuerLine, Unbound } from "./manifest.ts"
import type { Options } from "./options.ts"

const byBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b))

const NONE: Unbound = { Emails: 0, Domains: 0, Invitations: 0 }

/**
 * checkBindingRows refuses what the gateway's own loader doesn't look at. loadPolicy ignores a row with
 * nothing to attach to, so a crafted one would sit unseen, and bind when a matching binding was added
 * later.
 */
export const checkBindingRows = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const unreadable = (e: unknown) => refuse("The access bindings in this backup can't be read: %v", e)
    const all = yield* rows(sql, `SELECT kind, role_id, value, issuer FROM go_binding_issuers`).pipe(
      Effect.mapError(unreadable)
    )
    for (const r of all) {
      const [kind, role, value, issuer] = [text(r[0]), text(r[1]), text(r[2]), text(r[3])]
      let query: string
      switch (kind) {
        case "email":
          query = `SELECT COUNT(*) FROM auth_email_role_bindings WHERE role_id = ? AND email = ?`
          break
        case "email-domain":
          query = `SELECT COUNT(*) FROM auth_domain_role_bindings WHERE role_id = ? AND domain = ?`
          break
        default:
          return yield* refuse("A binding in this backup has an unknown kind: %q.", kind)
      }
      if (!validIssuer(issuer)) {
        return yield* refuse("A binding in this backup names something that isn't an issuer: %q.", issuer)
      }
      if ((yield* count(sql, query, [role, value]).pipe(Effect.mapError(unreadable))) === 0) {
        return yield* refuse("A binding's provider in this backup belongs to no binding: %s %q.", kind, value)
      }
      if (
        (yield* count(sql, `SELECT COUNT(*) FROM auth_roles WHERE id = ?`, [role]).pipe(
          Effect.mapError(unreadable)
        )) === 0
      ) {
        return yield* refuse("A binding's provider in this backup belongs to a role that doesn't exist: %q.", role)
      }
    }
    const invites = yield* rows(
      sql,
      `SELECT i.user_id, i.issuer, (SELECT COUNT(*) FROM auth_users u WHERE u.id = i.user_id) FROM go_invitation_issuers i`
    ).pipe(Effect.mapError((e) => refuse("The invitations in this backup can't be read: %v", e)))
    for (const r of invites) {
      const [user, issuer, n] = [text(r[0]), text(r[1]), Number(r[2] ?? 0)]
      if (n === 0) return yield* refuse("An invitation in this backup is for a user who doesn't exist: %q.", user)
      if (!validIssuer(issuer)) {
        return yield* refuse("An invitation in this backup names something that isn't an issuer: %q.", issuer)
      }
    }
  })

/** bindingsOf counts, per issuer, what a database's bindings and invitations cover. */
export const bindingsOf = (sql: SqlClient.SqlClient, access: BrowserAccess | undefined) =>
  Effect.gen(function* () {
    const active = issuersOf(access)
    const lines = new Map<string, { issuer: string; bindings: number; invitations: number; active: boolean }>()
    const line = (issuer: string) => {
      let l = lines.get(issuer)
      if (l === undefined) {
        l = { issuer, bindings: 0, invitations: 0, active: active.includes(issuer) }
        lines.set(issuer, l)
      }
      return l
    }
    for (const query of [
      `SELECT issuer, COUNT(*) FROM go_binding_issuers GROUP BY issuer`,
      `SELECT issuer, COUNT(*) FROM auth_subject_role_bindings GROUP BY issuer`
    ]) {
      for (const r of yield* rows(sql, query)) line(text(r[0])).bindings += Number(r[1] ?? 0)
    }
    for (const r of yield* rows(
      sql,
      `SELECT i.issuer, COUNT(*) FROM go_invitation_issuers i JOIN auth_users u ON u.id = i.user_id WHERE u.status = 'pending' GROUP BY i.issuer`
    )) {
      line(text(r[0])).invitations += Number(r[1] ?? 0)
    }
    const issuers: Array<IssuerLine> = [...lines.values()].sort((a, b) => byBytes(a.issuer, b.issuer))
    const c = yield* countUnbound(sql)
    const unbound: Unbound = { Emails: c.emails, Domains: c.domains, Invitations: c.invitations }
    return { issuers: issuers as ReadonlyArray<IssuerLine>, unbound }
  })

/** describeBindings is bindingsOf for what a backup is about to hold, for its manifest. */
export const describeBindings = (content: string, o: Options) =>
  withReadOnly(join(content, "local-base.db"), o, ({ sql }) =>
    Effect.gen(function* () {
      // A database from before bindings named a provider has no such tables yet.
      for (const table of ["go_binding_issuers", "go_invitation_issuers"]) {
        if (!(yield* tableExists(sql, table))) return { issuers: J.nil<IssuerLine>(), unbound: NONE }
      }
      const access = yield* loadAccess(content)
      return yield* bindingsOf(sql, access)
    })
  )

export const unboundTotal = (u: Unbound): number => u.Emails + u.Domains + u.Invitations

/**
 * unboundNote says what will happen to rows that name no provider. They were made before bindings named
 * one, and what becomes of them depends on how many providers there are at the next start.
 */
export const unboundNote = (u: Unbound, access: BrowserAccess | undefined): string => {
  const n = unboundTotal(u)
  if (n === 0) return ""
  const issuers = issuersOf(access)
  switch (issuers.length) {
    case 0:
      return `${n} email bindings and invitations name no sign-in provider. They grant nothing now, and whichever provider is added next takes them at the following start.`
    case 1:
      return `${n} email bindings and invitations name no sign-in provider. They adopt the only one, ${issuers[0]}, at the next start.`
  }
  return `${n} email bindings and invitations name no sign-in provider, and grant nothing until you choose one: local-base access bindings adopt --issuer <issuer>`
}

/**
 * bindingKeys lists a database's role bindings by role name, since a role's id doesn't survive a policy
 * being applied, along with the issuer each trusts.
 */
export const bindingKeys = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const out = new Map<string, string>()
    const withIssuers = yield* tableExists(sql, "go_binding_issuers")
    let emailIssuer = "''"
    let domainIssuer = "''"
    let emailJoin = ""
    let domainJoin = ""
    if (withIssuers) {
      emailIssuer = "COALESCE(i.issuer, '')"
      domainIssuer = "COALESCE(i.issuer, '')"
      emailJoin = ` LEFT JOIN go_binding_issuers i ON i.kind = 'email' AND i.role_id = b.role_id AND i.value = b.email`
      domainJoin = ` LEFT JOIN go_binding_issuers i ON i.kind = 'email-domain' AND i.role_id = b.role_id AND i.value = b.domain`
    }
    for (const q of [
      {
        query: `SELECT r.name, b.email, ${emailIssuer} FROM auth_email_role_bindings b JOIN auth_roles r ON r.id = b.role_id${emailJoin}`,
        kind: "email"
      },
      {
        query: `SELECT r.name, b.domain, ${domainIssuer} FROM auth_domain_role_bindings b JOIN auth_roles r ON r.id = b.role_id${domainJoin}`,
        kind: "email-domain"
      },
      {
        query: `SELECT r.name, b.subject, b.issuer FROM auth_subject_role_bindings b JOIN auth_roles r ON r.id = b.role_id`,
        kind: "subject"
      }
    ]) {
      for (const r of yield* rows(sql, q.query)) {
        const [role, value, issuer] = [text(r[0]), text(r[1]), text(r[2])]
        out.set(q.kind + "\0" + role + "\0" + value + "\0" + issuer, issuer)
      }
    }
    return out
  })

/**
 * returningBindings counts, per issuer, the bindings a backup holds and the target no longer does. Nothing
 * records that a binding was withdrawn, so it can only be reported, not kept withdrawn.
 */
export const returningBindings = (staged: SqlClient.SqlClient, target: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    if (!(yield* tableExists(target, "auth_email_role_bindings"))) return J.nil<IssuerLine>()
    const backed = yield* bindingKeys(staged)
    const now = yield* bindingKeys(target)
    const counts = new Map<string, number>()
    for (const [key, issuer] of backed) if (!now.has(key)) counts.set(issuer, (counts.get(issuer) ?? 0) + 1)
    const out: Array<IssuerLine> = [...counts].map(([issuer, n]) => ({
      issuer: issuer === "" ? "(naming no provider)" : issuer,
      bindings: n,
      invitations: 0,
      active: false
    }))
    return out.sort((a, b) => byBytes(a.issuer, b.issuer)) as ReadonlyArray<IssuerLine>
  })
