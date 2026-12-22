// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * An email address proves nothing by itself: what counts is who vouches for it
 * (internal/auth/issuers.go). Email and domain bindings and invitations each name the sign-in provider
 * they trust, so a provider added later can't sign in as someone else's people by claiming their
 * address (DESIGN §13.6, item 5b). The names live in Go's own tables, so a rollback finds its schema
 * as it left it. A binding or invitation with no name matches nobody.
 */
import { Effect } from "effect"
import { transaction } from "../store/transactions.ts"
import type { BrowserAccess } from "./access.ts"
import { canonical } from "./auth.ts"
import type { Identity } from "./decision.ts"
import { AccessError, joinComma, type Policy } from "./policy.ts"
import { type Db, exec, query, scanInt, scanNullString, scanString, type Sql } from "./sqlscan.ts"
import { equalFold } from "./web.ts"
import { compareBytes } from "../shared/order.ts"

/** The identity issuer of magic-link sign-ins. */
export const magicIssuer = (origin: string): string => origin + "/magic-link"

/** The providers that can sign someone in under this configuration, by the issuer their identities carry. */
export const issuersOf = (b: BrowserAccess | undefined): Array<string> => {
  if (b === undefined) return []
  const out: Array<string> = []
  switch (b.provider.kind) {
    case "cloudflare-access":
      out.push("https://" + b.provider.teamDomain)
      break
    case "direct":
      for (const r of b.provider.registrations) {
        if (r.kind === "oidc") out.push(r.issuer)
        else if (r.kind === "magic-link") out.push(magicIssuer(b.origin))
      }
  }
  return [...new Set(out)].sort(compareBytes)
}

/** The providers people can sign in through, by the names they are shown. */
const signInNames = (b: BrowserAccess | undefined): Array<string> => {
  if (b === undefined) return []
  if (b.provider.kind === "cloudflare-access") return ["Cloudflare Access"]
  return b.provider.registrations.filter((r) => r.kind === "oidc" || r.kind === "magic-link").map((r) => r.name)
}

/**
 * What anyone who can sign in gets without being named anywhere, or "" when that is nothing: a default
 * role, or provider-wide permissions with no policy. It is a warning, not a refusal.
 */
export const openSignIn = (cfg: BrowserAccess | undefined, p: Policy | undefined): string => {
  const names = signInNames(cfg)
  if (names.length === 0 || cfg === undefined) return ""
  let perms: ReadonlyArray<string> = []
  if (p === undefined) perms = cfg.permissions
  else if (p.defaultRole !== undefined) {
    for (const r of p.roles) if (r.name === p.defaultRole) perms = r.permissions
  }
  if (perms.length === 0) return ""
  let who = names[names.length - 1] ?? ""
  if (names.length > 1) who = joinComma(names.slice(0, -1)) + " or " + who
  return `Anyone who can sign in through ${who} gets: ${joinComma(canonical(perms))}.`
}

const issuerRequired = (what: string, issuers: ReadonlyArray<string>) =>
  new AccessError({
    code: "issuer-required",
    message: `${what} must name the sign-in provider that vouches for it, because several are configured. Add "issuer" with one of: ${joinComma(issuers)}.`
  })

export const issuerUnknown = (issuer: string, issuers: ReadonlyArray<string>) =>
  new AccessError({
    code: "issuer-unknown",
    message: `${issuer} is not a configured sign-in provider; ${issuers.length > 0 ? "these are: " + joinComma(issuers) : "no provider is"}.`
  })

/**
 * Who vouches for an address when nobody said: the provider the person adding their own address
 * signed in with, or the only one there is. It never guesses between several. With none configured it
 * answers "".
 */
const chooseIssuer = (
  what: string,
  email: string,
  issuers: ReadonlyArray<string>,
  caller: Identity | undefined
): string | AccessError => {
  if (
    caller !== undefined &&
    email !== "" &&
    equalFold(caller.verifiedEmail, email) &&
    issuers.includes(caller.issuer)
  ) {
    return caller.issuer
  }
  if (issuers.length === 0) return ""
  if (issuers.length === 1) return issuers[0] ?? ""
  return issuerRequired(what, issuers)
}

/** Names the provider on each email and domain binding that has none, in place. */
export const bindIssuers = (
  p: Policy,
  issuers: ReadonlyArray<string>,
  caller: Identity | undefined
): AccessError | undefined => {
  for (const b of p.bindings) {
    if (b.issuer !== "") continue // already named, as a subject binding always is
    const issuer = chooseIssuer("A binding for " + b.email + b.domain, b.email, issuers, caller)
    if (issuer instanceof AccessError) return issuer
    b.issuer = issuer
  }
  return undefined
}

/** The provider an invitation is for: the one named, or chooseIssuer's answer. */
export const inviteIssuer = (
  named: string,
  email: string,
  issuers: ReadonlyArray<string>,
  caller: Identity | undefined
): string | AccessError => {
  if (named === "") return chooseIssuer("An invitation", email, issuers, caller)
  if (issuers.length > 0 && !issuers.includes(named)) return issuerUnknown(named, issuers)
  return named
}

/** What says nothing yet about who vouches for it. */
interface Unbound {
  bindings: Array<readonly [string, string, string]> // kind, role id, value
  open: Array<string> // users with no identity yet
  linked: Map<string, string> // users already signed in through one provider
}

const loadUnbound = (sql: Sql) =>
  Effect.gen(function* () {
    const u: Unbound = { bindings: [], open: [], linked: new Map() }
    for (const t of [
      { kind: "email", table: "auth_email_role_bindings", column: "email" },
      { kind: "email-domain", table: "auth_domain_role_bindings", column: "domain" }
    ]) {
      const rows = yield* query(
        sql,
        `SELECT b.role_id AS role_id, b.${t.column} AS value FROM ${t.table} b WHERE NOT EXISTS
			(SELECT 1 FROM go_binding_issuers i WHERE i.kind = ? AND i.role_id = b.role_id AND i.value = b.${t.column})`,
        t.kind
      )
      for (const r of rows) {
        u.bindings.push([t.kind, yield* scanString(r, "role_id", 0), yield* scanString(r, "value", 1)])
      }
    }
    const rows = yield* query(
      sql,
      `SELECT u.id AS id, (SELECT COUNT(DISTINCT a.issuer) FROM auth_identities a WHERE a.user_id = u.id) AS n,
		(SELECT MIN(a.issuer) FROM auth_identities a WHERE a.user_id = u.id) AS issuer FROM auth_users u
		WHERE u.status != 'removed' AND NOT EXISTS (SELECT 1 FROM go_invitation_issuers i WHERE i.user_id = u.id)`
    )
    for (const r of rows) {
      const id = yield* scanString(r, "id", 0)
      const n = yield* scanInt(r, "n", 1)
      if (n === 0) u.open.push(id)
      else if (n === 1) u.linked.set(id, scanNullString(r, "issuer") ?? "")
      // Someone linked through several providers needs no name to sign in, and naming one of them
      // would be a guess.
    }
    return u
  })

const writeUnbound = (sql: Sql, u: Unbound, issuer: string) =>
  Effect.gen(function* () {
    let n = 0
    for (const [kind, role, value] of u.bindings) {
      yield* exec(
        sql,
        `INSERT INTO go_binding_issuers (kind, role_id, value, issuer) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        kind,
        role,
        value,
        issuer
      )
      n++
    }
    const name = (id: string, issuer: string) =>
      exec(
        sql,
        `INSERT INTO go_invitation_issuers (user_id, issuer) VALUES (?, ?) ON CONFLICT (user_id) DO NOTHING`,
        id,
        issuer
      )
    for (const id of u.open) {
      yield* name(id, issuer)
      n++
    }
    for (const [id, linked] of u.linked) {
      yield* name(id, linked)
      n++
    }
    return n
  })

/** What names no provider, and so grants nothing. */
export interface UnboundCount {
  readonly emails: number
  readonly domains: number
  readonly invitations: number
}

export const unboundTotal = (c: UnboundCount): number => c.emails + c.domains + c.invitations

/** What to tell someone who can act on it, or "" when there is nothing to say. */
export const unboundNotice = (c: UnboundCount): string =>
  unboundTotal(c) === 0
    ? ""
    : `${unboundTotal(c)} bindings and invitations are not bound to a sign-in provider, so they grant nothing. Run: local-base access bindings adopt --issuer <issuer>`

/**
 * Counts what names no provider. People linked through a provider already sign in, and are named at
 * the next start without anyone choosing, so they don't count.
 */
export const countUnbound = Effect.fn("auth.countUnbound")(function* (sql: Sql) {
  const u = yield* loadUnbound(sql)
  const c: UnboundCount = {
    emails: u.bindings.filter((b) => b[0] === "email").length,
    domains: u.bindings.filter((b) => b[0] !== "email").length,
    invitations: u.open.length
  }
  return c
})

/**
 * Names the provider on bindings and invitations that have none, and reports how many. With one
 * provider there is nothing to guess. With several it never guesses: those rows keep granting nothing
 * until someone chooses (adoptBindingIssuer). People already linked through one provider need no choice
 * either way.
 */
export const adoptBindingIssuers = Effect.fn("auth.adoptBindingIssuers")(function* (
  db: Db,
  cfg: BrowserAccess | undefined
) {
  const issuers = issuersOf(cfg)
  if (issuers.length === 0) return 0
  const sql = db.sql
  return yield* transaction(
    sql,
    "auth.AdoptBindingIssuers",
    Effect.gen(function* () {
      const u = yield* loadUnbound(sql)
      if (issuers.length > 1) {
        u.bindings = []
        u.open = []
      }
      return yield* writeUnbound(sql, u, issuers[0] ?? "")
    })
  )
})

/** Names one configured provider on everything that has none: the answer when several are configured. */
export const adoptBindingIssuer = Effect.fn("auth.adoptBindingIssuer")(function* (
  db: Db,
  cfg: BrowserAccess | undefined,
  issuer: string
) {
  const issuers = issuersOf(cfg)
  if (!issuers.includes(issuer)) return yield* issuerUnknown(issuer, issuers)
  const sql = db.sql
  return yield* transaction(
    sql,
    "auth.AdoptBindingIssuer",
    Effect.flatMap(loadUnbound(sql), (u) => writeUnbound(sql, u, issuer))
  )
})
