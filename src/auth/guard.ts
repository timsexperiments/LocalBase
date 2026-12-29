// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Lockout and authority rules for access management. Whoever
 * makes a change, the API refuses one that would leave the caller without access:manage, disable or
 * forget the caller's own record, or leave no identity able to manage access; and nobody may change
 * roles, bindings, people or sign-in beyond the permissions they hold. `local-base access` on the host
 * stays the recovery path and only warns.
 */
import { Effect } from "effect"
import type { APIKey } from "../store/keys.ts"
import { listAPIKeys } from "../store/keys.ts"
import type { BrowserAccess } from "./access.ts"
import { canonical } from "./auth.ts"
import { ERR_WIDER_USER, grantRefused, missing, needs, refusedPolicy, refusedSignIn } from "./authority.ts"
import type { Identity } from "./decision.ts"
import { issuersOf, issuerUnknown } from "./issuers.ts"
import { AccessError, type Binding, bindingKey, clonePolicy, type Policy } from "./policy.ts"
import { loadPolicy } from "./policyStore.ts"
import { type Db, query, scanString } from "./sqlscan.ts"
import { listUsers } from "./users.ts"
import { sameAddress, toLower } from "./web.ts"
import { parseRFC3339 } from "../shared/time.ts"

/** A managed user with the identities linked to it. */
export interface GuardUser {
  id: string
  email: string
  status: string
  roles: Array<string>
  /** The provider that can claim this record. */
  issuer: string
  /** issuer, subject */
  identities: Array<readonly [string, string]>
}

export const guardUser = (u: Partial<GuardUser>): GuardUser => ({
  id: "",
  email: "",
  status: "",
  roles: [],
  issuer: "",
  identities: [],
  ...u
})

/** Lockout errors: one stable code (409 would_lock_out_admins), a message each. */
export const ERR_SELF_LOCKOUT = new AccessError({
  code: "would-lock-out-admins",
  message:
    "You can't remove your own access management: you would lose access:manage. Ask another administrator, or use `local-base access` on the host."
})
export const ERR_SELF_RECORD = new AccessError({
  code: "would-lock-out-admins",
  message:
    "You can't disable or remove your own account. Ask another administrator, or use `local-base access` on the host."
})
export const ERR_SELF_KEY = new AccessError({
  code: "would-lock-out-admins",
  message:
    "You can't remove access:manage from the API key you are using. Use another key, or `local-base keys` on the host."
})
export const ERR_LAST_MANAGER = new AccessError({
  code: "would-lock-out-admins",
  message:
    "This change would leave nobody able to manage access. Keep at least one active person, binding or API key with access:manage."
})

/** A person no sign-in may act as. */
const refusedStatus = (status: string): boolean => status !== "active" && status !== "pending"

/** A key that is neither revoked nor expired. */
export const activeKey = (k: APIKey): boolean => {
  if (k.revokedAt !== undefined) return false
  if (k.expiresAt === undefined) return true
  const t = parseRFC3339(k.expiresAt)
  return t !== undefined && t > Date.now()
}

const rolesByName = (p: Policy | undefined): Map<string, Array<string>> =>
  new Map((p?.roles ?? []).map((r) => [r.name, r.permissions]))

const bindingSet = (p: Policy | undefined): Map<string, Binding> =>
  new Map((p?.bindings ?? []).map((b) => [bindingKey(b), b]))

const defaultRole = (p: Policy | undefined): string => p?.defaultRole ?? ""

const sameList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((x, i) => x === b[i])

/** A snapshot of the policy and managed users the rules read. */
export class Guard {
  constructor(
    /** undefined: no policy (provider-wide permissions apply). */
    public policy: Policy | undefined = undefined,
    public users: Array<GuardUser> = [],
    /** The provider-wide permissions without a policy. */
    public providerPerms: ReadonlyArray<string> = [],
    /** The sign-in providers configured: nobody signs in through another. */
    public issuers: ReadonlyArray<string> = [],
    /** The active API keys with access:manage: principals too, so they count when deciding whether anyone can still manage. */
    public keyManagers: Array<string> = []
  ) {}

  /** Copies the snapshot so a change can be tried on it. */
  clone(): Guard {
    return new Guard(
      this.policy === undefined ? undefined : clonePolicy(this.policy),
      this.users.map((u) => ({ ...u, roles: [...u.roles] })),
      this.providerPerms,
      this.issuers,
      [...this.keyManagers]
    )
  }

  /** The managed user with an email (case-insensitive), or undefined. */
  user(email: string): GuardUser | undefined {
    const e = toLower(email)
    return e === "" ? undefined : this.users.find((u) => u.email === e)
  }

  private role(name: string): ReadonlyArray<string> | undefined {
    return this.policy?.roles.find((r) => r.name === name)?.permissions
  }

  private roleManages(name: string): boolean {
    return (this.role(name) ?? []).includes("access:manage")
  }

  /** Counts the people who have not been removed. */
  managed(): number {
    return this.users.filter((u) => u.status !== "removed").length
  }

  /**
   * The managed user an identity signs in as: the one it is linked to, else an invitation for its
   * verified email from the provider it was made for, which a removed account can claim too. A refused
   * address counts whichever provider vouches for it.
   */
  private linked(id: Pick<Identity, "issuer" | "subject" | "verifiedEmail">): GuardUser | undefined {
    const own = this.users.find((u) => u.identities.some(([i, s]) => i === id.issuer && s === id.subject))
    if (own !== undefined && own.status !== "removed") return own
    const u = this.user(id.verifiedEmail)
    // An email link's subject is the record it was sent for, and never another's.
    const anothers = this.users.some((x) => x.id === id.subject && x.id !== u?.id)
    if (own !== undefined) return !anothers && u?.status === "pending" && u.issuer === id.issuer ? u : own
    return u !== undefined && (refusedStatus(u.status) || u.issuer === id.issuer) ? u : undefined
  }

  /** Whether an identity would have access:manage, resolved as resolvePolicy resolves it. */
  canManage(id: Identity): boolean {
    if (!this.issuers.includes(id.issuer)) return false
    if (this.policy === undefined) return this.providerPerms.includes("access:manage")
    const u = this.linked(id)
    if (u !== undefined && refusedStatus(u.status)) return false
    if (this.policy.defaultRole !== undefined && this.roleManages(this.policy.defaultRole)) return true
    const email = toLower(id.verifiedEmail)
    for (const b of this.policy.bindings) {
      if (!this.roleManages(b.role)) continue
      switch (b.kind) {
        case "subject":
          if (b.issuer === id.issuer && b.subject === id.subject) return true
          break
        case "email":
          if (email !== "" && b.email === email && b.issuer === id.issuer) return true
          break
        case "email-domain": {
          const at = email.lastIndexOf("@")
          if (at >= 0 && b.domain === email.slice(at + 1) && b.issuer === id.issuer) return true
          break
        }
      }
    }
    return u !== undefined && u.roles.some((r) => this.roleManages(r))
  }

  /** Whether some identity could still manage access. */
  hasManager(): boolean {
    if (this.keyManagers.length > 0) return true
    if (this.issuers.length === 0) return false // nobody can sign in
    if (this.policy === undefined) return this.providerPerms.includes("access:manage")
    const blocked = (u: GuardUser | undefined) => u !== undefined && refusedStatus(u.status)
    if (this.policy.defaultRole !== undefined && this.roleManages(this.policy.defaultRole)) return true
    for (const b of this.policy.bindings) {
      if (!this.roleManages(b.role) || !this.issuers.includes(b.issuer)) continue
      switch (b.kind) {
        case "email-domain":
          return true
        case "email":
          if (!blocked(this.user(b.email))) return true
          break
        case "subject":
          if (!blocked(this.linked({ issuer: b.issuer, subject: b.subject, verifiedEmail: "" }))) return true
          break
      }
    }
    for (const u of this.users) {
      if (blocked(u) || !this.canSignIn(u)) continue
      if (u.roles.some((r) => this.roleManages(r))) return true
    }
    return false
  }

  /** Whether a configured provider can reach this person. */
  private canSignIn(u: GuardUser): boolean {
    return this.issuers.includes(u.issuer) || u.identities.some(([i]) => this.issuers.includes(i))
  }

  /**
   * Applies change to a copy and refuses a lockout. caller is the signed-in identity making it, or
   * undefined for API keys and the host.
   */
  checkChange(caller: Identity | undefined, change: (next: Guard) => void): AccessError | undefined {
    const next = this.clone()
    change(next)
    if (caller !== undefined && this.canManage(caller) && !next.canManage(caller)) return ERR_SELF_LOCKOUT
    if (this.hasManager() && !next.hasManager()) return ERR_LAST_MANAGER
    return undefined
  }

  /** Whether a managed user is the caller's own record. */
  isCaller(caller: Identity | undefined, email: string): boolean {
    if (caller === undefined) return false
    const u = this.user(email)
    if (u === undefined) return false
    const l = this.linked(caller)
    if (l !== undefined && l.id === u.id) return true
    return caller.verifiedEmail !== "" && sameAddress(caller.verifiedEmail, email)
  }

  /**
   * Refuses removing access:manage from the calling key (callerKey is its id, or ""), and a change that
   * leaves nobody able to manage access. Rotating counts as removal unless the caller rotates its own
   * key. scopes are the new permissions of a set-scopes.
   */
  checkKeyChange(
    callerKey: string,
    target: APIKey,
    action: string,
    scopes: ReadonlyArray<string> = []
  ): AccessError | undefined {
    if (!target.scopes.includes("access:manage")) return undefined
    const self = callerKey === target.id
    switch (action) {
      case "revoke":
        break
      case "rotate":
        if (self) return undefined
        break
      case "set-scopes":
        if (scopes.includes("access:manage")) return undefined
        if (self) return ERR_SELF_KEY
        break
      default:
        return undefined
    }
    return this.checkChange(undefined, (next) => {
      next.keyManagers = next.keyManagers.filter((id) => id !== target.id)
    })
  }

  // --- authority

  /** Everything a sign-in could resolve to: every role, and the provider-wide permissions. */
  private signInReach(): Array<string> {
    return [...this.providerPerms, ...(this.policy?.roles.flatMap((r) => r.permissions) ?? [])]
  }

  /** What a managed person resolves to, as resolvePolicy resolves it. */
  private userReach(u: GuardUser): ReadonlyArray<string> {
    if (this.policy === undefined) return this.providerPerms
    const reach: Array<string> = []
    const add = (name: string) => reach.push(...(this.role(name) ?? []))
    for (const name of u.roles) add(name)
    if (this.policy.defaultRole !== undefined) add(this.policy.defaultRole)
    const domain = u.email.slice(u.email.lastIndexOf("@") + 1)
    for (const b of this.policy.bindings) {
      switch (b.kind) {
        case "email":
          if (b.email === u.email) add(b.role)
          break
        case "email-domain":
          if (b.domain === domain) add(b.role)
          break
        case "subject":
          if (u.identities.some(([i, s]) => i === b.issuer && s === b.subject)) add(b.role)
          break
      }
    }
    return reach
  }

  /**
   * Judges a change to providers or email delivery: whoever changes them could reach any role anyone
   * holds, so the caller must already hold all of it, and any provider-wide permissions it sets.
   */
  checkSignInChange(holds: ReadonlyArray<string>, permissions: ReadonlyArray<string>): AccessError | undefined {
    return needs(holds, [...this.signInReach(), ...permissions], refusedSignIn)
  }

  /** Judges giving someone these roles. An unknown role is left for the call that assigns it to refuse. */
  checkGrantRoles(holds: ReadonlyArray<string>, roles: ReadonlyArray<string>): AccessError | undefined {
    return needs(
      holds,
      roles.flatMap((name) => this.role(name) ?? []),
      grantRefused
    )
  }

  /** Judges acting on a managed person. An unknown person is left for the call that acts on them to refuse. */
  checkUser(holds: ReadonlyArray<string>, email: string): AccessError | undefined {
    const u = this.user(email)
    if (u !== undefined && u.status !== "removed" && missing(holds, this.userReach(u)).length > 0) return ERR_WIDER_USER
    return undefined
  }

  /** Judges signing out an address, with a record or without, and the accounts whose sessions that ends. */
  checkSignOut(
    holds: ReadonlyArray<string>,
    email: string,
    accounts: ReadonlyArray<Identity>
  ): AccessError | undefined {
    const reach = [
      this.user(email) ?? guardUser({ email: toLower(email) }),
      ...accounts.map((a) => guardUser({ email: toLower(a.verifiedEmail), identities: [[a.issuer, a.subject]] }))
    ].flatMap((u) => this.userReach(u))
    return missing(holds, reach).length > 0 ? ERR_WIDER_USER : undefined
  }

  /** Judges inviting a removed person back, which returns every binding and the default role to them. */
  checkRestore(holds: ReadonlyArray<string>, email: string): AccessError | undefined {
    const u = this.user(email)
    if (u?.status === "removed" && missing(holds, this.userReach(u)).length > 0) return ERR_WIDER_USER
    return undefined
  }

  /**
   * Judges replacing the policy with next (undefined: clearing it). What stays the same needs nothing;
   * everything that changes needs what it touches, before and after. Moving between no policy and a
   * policy replaces the provider-wide permissions of everyone signing in.
   */
  checkPolicyChange(holds: ReadonlyArray<string>, next: Policy | undefined): AccessError | undefined {
    const want: Array<string> = []
    if ((this.policy === undefined) !== (next === undefined)) want.push(...this.providerPerms)
    const before = rolesByName(this.policy)
    const after = rolesByName(next)
    for (const [name, old] of before) {
      const now = after.get(name)
      if (now === undefined || !sameList(canonical(old), canonical(now))) want.push(...old, ...(now ?? []))
    }
    for (const [name, now] of after) if (!before.has(name)) want.push(...now)
    const had = bindingSet(this.policy)
    const has = bindingSet(next)
    for (const [key, b] of had) if (!has.has(key)) want.push(...(before.get(b.role) ?? []))
    for (const [key, b] of has) if (!had.has(key)) want.push(...(after.get(b.role) ?? []))
    const oldDefault = defaultRole(this.policy)
    const newDefault = defaultRole(next)
    if (oldDefault !== newDefault) want.push(...(before.get(oldDefault) ?? []), ...(after.get(newDefault) ?? []))
    return needs(holds, want, refusedPolicy)
  }

  // --- issuers

  /**
   * Refuses a new email or domain binding on a provider that isn't configured. One that is already
   * there may stay: its provider may come back, and until it does the binding matches nobody.
   */
  checkBindingIssuers(next: Policy): AccessError | undefined {
    const had = bindingSet(this.policy)
    for (const b of next.bindings) {
      if (b.kind !== "subject" && b.issuer !== "" && !had.has(bindingKey(b)) && !this.issuers.includes(b.issuer)) {
        return issuerUnknown(b.issuer, this.issuers)
      }
    }
    return undefined
  }
}

/** Reads the current state. cfg is the browser access configuration, or undefined. */
export const loadGuard = Effect.fnUntraced(function* (db: Db, cfg: BrowserAccess | undefined) {
  const policy = yield* loadPolicy(db.sql)
  const g = new Guard(policy, [], cfg?.permissions ?? [], issuersOf(cfg))
  for (const k of yield* listAPIKeys(db.sql)) {
    if (activeKey(k) && k.scopes.includes("access:manage")) g.keyManagers.push(k.id)
  }
  // Removed people too: a sign-in stays refused for them, whatever a binding says.
  for (const u of yield* listUsers(db, true)) {
    const gu = guardUser({
      id: u.id,
      email: toLower(u.email),
      status: u.status,
      roles: [...u.roles],
      issuer: u.issuer
    })
    for (const r of yield* query(db.sql, `SELECT issuer, subject FROM auth_identities WHERE user_id = ?`, u.id)) {
      gu.identities.push([yield* scanString(r, "issuer", 0), yield* scanString(r, "subject", 1)])
    }
    g.users.push(gu)
  }
  // Records whose address was invited again: the accounts linked to them stay out.
  const released = new Map<string, GuardUser>()
  for (const r of yield* query(
    db.sql,
    `SELECT i.user_id AS user_id, i.issuer AS issuer, i.subject AS subject FROM auth_identities i JOIN auth_users u ON u.id = i.user_id
		WHERE u.status = 'removed' AND NOT EXISTS (SELECT 1 FROM auth_user_emails e WHERE e.user_id = u.id)`
  )) {
    const id = yield* scanString(r, "user_id", 0)
    const u = released.get(id) ?? guardUser({ id, status: "removed" })
    released.set(id, u)
    u.identities.push([yield* scanString(r, "issuer", 1), yield* scanString(r, "subject", 2)])
  }
  g.users.push(...released.values())
  return g
})
