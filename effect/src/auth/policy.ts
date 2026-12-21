// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The browser access policy (internal/auth/policy.go, access-control.ts): roles with permissions,
 * bindings by subject, email or email domain, and an optional default role. Policies are plain
 * mutable records, as Go's structs are: Normalize and BindIssuers change the one they are given, and
 * {@link clonePolicy} is the copy that keeps an original as it was.
 */
import { Data } from "effect"
import { createHash } from "node:crypto"
import { marshal } from "../lease/record.ts"
import { canonical, isPermission, PERMISSIONS } from "./auth.ts"
import { validIssuer } from "./urls.ts"
import { byteLen, goToLower, parseIP } from "./web.ts"

/** A named permission set. */
export interface Role {
  name: string
  description: string
  permissions: Array<string>
}

/**
 * Grants a role to a subject, an email or an email domain. issuer is the sign-in provider it trusts:
 * a subject belongs to one, and an email or domain binding names the one that vouches for the address.
 * An email or domain binding without one ("") matches nobody.
 */
export interface Binding {
  kind: string
  role: string
  issuer: string
  subject: string
  email: string
  domain: string
}

/** A binding with only the fields given set; the rest "". */
export const binding = (b: Partial<Binding> & { readonly kind: string; readonly role: string }): Binding => ({
  issuer: "",
  subject: "",
  email: "",
  domain: "",
  ...b
})

/** The access control configuration. */
export interface Policy {
  roles: Array<Role>
  bindings: Array<Binding>
  defaultRole: string | undefined
}

/** A domain error with a TS code. */
export class AccessError extends Data.TaggedError("AccessError")<{ readonly code: string; readonly message: string }> {}

/** A policy Normalize refused, in Go's words. */
export class PolicyError extends Data.TaggedError("PolicyError")<{ readonly message: string }> {}

/**
 * Refuses a policy no one could manage access under. It is plainer than TS's "At least one reachable
 * role must grant access:manage." (DESIGN §13.6 item 12).
 */
export const POLICY_LOCKOUT_MESSAGE =
  "This policy would lock everyone out: at least one person it names must be able to manage access."

export class PolicyLockoutError extends Data.TaggedError("PolicyLockoutError")<{ readonly message: string }> {
  constructor() {
    super({ message: POLICY_LOCKOUT_MESSAGE })
  }
}

/** A binding's JSON as Go's Binding.MarshalJSON writes it: the fields of its kind, in TS key order. */
export const bindingJSON = (b: Binding): string => {
  switch (b.kind) {
    case "subject":
      return marshal({ kind: b.kind, role: b.role, issuer: b.issuer, subject: b.subject })
    case "email":
      return marshal(
        b.issuer === ""
          ? { kind: b.kind, role: b.role, email: b.email }
          : { kind: b.kind, role: b.role, email: b.email, issuer: b.issuer }
      )
  }
  return marshal(
    b.issuer === ""
      ? { kind: b.kind, role: b.role, domain: b.domain }
      : { kind: b.kind, role: b.role, domain: b.domain, issuer: b.issuer }
  )
}

/** The value of a binding as a Go map key: every field. */
export const bindingKey = (b: Binding): string =>
  JSON.stringify([b.kind, b.role, b.issuer, b.subject, b.email, b.domain])

/** A policy as json.Marshal writes it. */
export const policyJSON = (p: Policy): string =>
  `{"roles":[${p.roles
    .map(
      (r) =>
        `{"name":${marshal(r.name)},"description":${marshal(r.description)},"permissions":${marshal(r.permissions)}}`
    )
    .join(",")}],"bindings":[${p.bindings.map(bindingJSON).join(",")}],"defaultRole":${
    p.defaultRole === undefined ? "null" : marshal(p.defaultRole)
  }}`

/** A deep copy: normalizing or binding it leaves p as it was. */
export const clonePolicy = (p: Policy): Policy => ({
  roles: p.roles.map((r) => ({ ...r, permissions: [...r.permissions] })),
  bindings: p.bindings.map((b) => ({ ...b })),
  defaultRole: p.defaultRole
})

/**
 * Gives one address every permission, through one provider, and nobody else anything. It has a member
 * role for people added later, bound to nobody.
 */
export const starterPolicy = (email: string, issuer: string): Policy => ({
  roles: [
    { name: "admin", description: "Full LocalBase administration", permissions: [...PERMISSIONS] },
    { name: "member", description: "Chat and model discovery", permissions: ["inference:chat", "models:read"] }
  ],
  bindings: [binding({ kind: "email", role: "admin", email, issuer })],
  defaultRole: undefined
})

const ROLE_NAME = /^[a-z][a-z0-9-]*$/
const DOMAIN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/

export const validRoleName = (name: string): boolean => ROLE_NAME.test(name)

// RFC 5322 atext, as net/mail reads it: printable ASCII but the specials, and any non-ASCII.
const ATEXT = "[!#$%&'*+\\-/=?^_`{|}~A-Za-z0-9\\u0080-\\u{10FFFF}]"
const DOT_ATOM = `${ATEXT}+(?:\\.${ATEXT}+)*`
const ADDR_SPEC = new RegExp(`^${DOT_ATOM}@(?:${DOT_ATOM}|\\[([!-Z^-~\\u0080-\\u{10FFFF}]*)\\])$`, "u")

/**
 * A lowercased address, or "": what mail.ParseAddress reads back as the same text, an addr-spec with no
 * display name, comment or quoting.
 */
export const validEmail = (s: string): string => {
  if (byteLen(s) > 320) return ""
  const m = ADDR_SPEC.exec(s)
  if (m === null) return ""
  // consumeDomainLiteral: a domain literal must be an IP address (net.ParseIP).
  if (m[1] !== undefined && parseIP(m[1]) === undefined) return ""
  return goToLower(s)
}

const validBoundIssuer = (issuer: string): boolean => issuer === "" || (byteLen(issuer) <= 2048 && validIssuer(issuer))

/** Validates a policy and normalizes emails, domains and permission order, in place. */
export const normalizePolicy = (p: Policy): PolicyError | PolicyLockoutError | undefined => {
  if (p.roles.length < 1 || p.roles.length > 64) return new PolicyError({ message: "roles: must list 1 to 64 roles" })
  if (p.bindings.length > 256) return new PolicyError({ message: "bindings: at most 256" })
  const roles = new Map<string, Role>()
  for (let i = 0; i < p.roles.length; i++) {
    const r = p.roles[i] as Role
    if (byteLen(r.name) > 64 || !ROLE_NAME.test(r.name) || byteLen(r.description) > 256) {
      return new PolicyError({ message: `roles.${i}: invalid role` })
    }
    for (const perm of r.permissions) {
      if (!isPermission(perm)) return new PolicyError({ message: `roles.${i}.permissions: unknown permission ${perm}` })
    }
    r.permissions = canonical(r.permissions)
    if (roles.has(r.name)) return new PolicyError({ message: "Role names must be unique." })
    roles.set(r.name, r)
  }
  if (p.defaultRole !== undefined && !roles.has(p.defaultRole)) {
    return new PolicyError({ message: "Default role must exist." })
  }
  const seen = new Set<string>()
  const reachable = new Set<string>()
  if (p.defaultRole !== undefined) reachable.add(p.defaultRole)
  for (let i = 0; i < p.bindings.length; i++) {
    const b = p.bindings[i] as Binding
    if (!roles.has(b.role)) return new PolicyError({ message: `Unknown role: ${b.role}` })
    switch (b.kind) {
      case "subject":
        if (
          b.issuer === "" ||
          byteLen(b.issuer) > 2048 ||
          b.subject === "" ||
          byteLen(b.subject) > 512 ||
          b.email !== "" ||
          b.domain !== ""
        ) {
          return new PolicyError({ message: `bindings.${i}: invalid subject binding` })
        }
        break
      case "email":
        b.email = validEmail(b.email)
        if (b.email === "" || b.domain !== "" || !validBoundIssuer(b.issuer)) {
          return new PolicyError({ message: `bindings.${i}: invalid email binding` })
        }
        break
      case "email-domain":
        b.domain = goToLower(b.domain)
        if (!DOMAIN.test(b.domain) || byteLen(b.domain) > 253 || b.email !== "" || !validBoundIssuer(b.issuer)) {
          return new PolicyError({ message: `bindings.${i}: invalid domain binding` })
        }
        break
      default:
        return new PolicyError({ message: `bindings.${i}.kind: invalid` })
    }
    const key = bindingJSON(b)
    if (seen.has(key)) return new PolicyError({ message: "Bindings must be unique." })
    seen.add(key)
    reachable.add(b.role)
  }
  for (const name of reachable) {
    if (roles.get(name)?.permissions.includes("access:manage")) return undefined
  }
  return new PolicyLockoutError()
}

const sha256Hex = (s: string): string => createHash("sha256").update(s).digest("hex")

/** Go's sort.Strings order: bytewise. */
export const byteOrder = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b))

/** The sha256 of the canonical policy (accessControlRevision); undefined for no policy. */
export const revision = (p: Policy | undefined): string | undefined => {
  if (p === undefined) return undefined
  const roles = [...p.roles]
    .sort((a, b) => byteOrder(a.name, b.name))
    .map((r) => ({ ...r, permissions: [...r.permissions].sort(byteOrder) }))
  const bindings = [...p.bindings].sort((a, b) => byteOrder(bindingJSON(a), bindingJSON(b)))
  return sha256Hex(policyJSON({ roles, bindings, defaultRole: p.defaultRole }))
}

/** A binding row's id: the sha256 of its parts as a JSON list. */
export const bindingId = (...parts: ReadonlyArray<string>): string => sha256Hex(marshal(parts))

/** time.Now().UTC().Format("2006-01-02T15:04:05.000Z"). */
export const now = (): string => new Date().toISOString()

/** Names joined with ", ". */
export const joinComma = (s: ReadonlyArray<string>): string => s.join(", ")
