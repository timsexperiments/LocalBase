// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The admin page's reading of the API's answers, and the views its template draws. */
import { Effect } from "effect"
import * as Auth from "../auth/auth.ts"
import { hasPolicy } from "../auth/policyStore.ts"
import { grantCommand } from "../auth/roleAge.ts"
import { type Binding, type Policy, type Role, policyJSON } from "../auth/policy.ts"
import { sameAddress } from "../auth/web.ts"
import { isObject } from "../shared/guards.ts"
import type { Store } from "../store/handle.ts"
import { parseRFC3339 } from "../usage/usage.ts"
import type { Req } from "./http.ts"
import { PERMISSION_LABELS } from "./settings.ts"
import { num, optionalString, records, str, strings } from "./json.ts"

const PERMISSION_WORDS = new Map(PERMISSION_LABELS)

/** The permission picker's groups, in order. */
const PERMISSION_GROUPS: ReadonlyArray<{ readonly Label: string; readonly Prefix: string }> = [
  { Label: "Inference", Prefix: "inference:" },
  { Label: "Models", Prefix: "models:" },
  { Label: "The web", Prefix: "web:" },
  { Label: "Tools", Prefix: "tools:" },
  { Label: "API keys", Prefix: "keys:" },
  { Label: "Browser access", Prefix: "access:" },
  { Label: "Sessions", Prefix: "sessions:" },
  { Label: "System", Prefix: "system:" }
]

export interface PermGroup {
  Label: string
  Perms: Array<{ ID: string; Words: string; Checked: boolean }>
}

/** The picker with a selection. */
export const pickerGroups = (selected: ReadonlyArray<string>): Array<PermGroup> => {
  const out: Array<PermGroup> = []
  for (const g of PERMISSION_GROUPS) {
    const perms = Auth.PERMISSIONS.filter((p) => p.startsWith(g.Prefix)).map((p) => ({
      ID: p,
      Words: PERMISSION_WORDS.get(p) ?? p,
      Checked: selected.includes(p)
    }))
    if (perms.length > 0) out.push({ Label: g.Label, Perms: perms })
  }
  return out
}

/** The known permissions a form checked, in canonical order. */
export const formPermissions = (r: Req, name: string): Array<string> => {
  const got = r.postFormValues(name)
  return Auth.PERMISSIONS.filter((p) => got.includes(p))
}

export interface Registration {
  Kind: string
  ID: string
  Name: string
  Issuer: string
  ClientID: string
  ClientAuthentication: string
}

export interface RoleView {
  Name: string
  Description: string
  Permissions: Array<string>
  /** Permissions newer than the role, which it lacks. */
  Newer: Array<string>
}

export interface UserRecord {
  ID: string
  Email: string
  Status: string
  Roles: Array<string>
  Issuer: string
  CreatedAt: string
  UpdatedAt: string
}

/** What /_localbase/access-management answers. */
export interface AccessState {
  Config:
    | {
        Origin: string
        Permissions: Array<string>
        Provider: { Kind: string; TeamDomain: string; Audience: string; Registrations: Array<Registration> }
      }
    | undefined
  EmailDelivery: { Host: string; Port: number; Security: string; Authentication: string; From: string } | undefined
  /** The policy as the template reads it. */
  Policy: { Roles: Array<Role>; Bindings: Array<Binding>; DefaultRole: string | undefined } | undefined
  /** The same policy, to change and send back. */
  policy: Policy | undefined
  PolicyRevision: string | undefined
  Roles: Array<RoleView>
  Users: Array<UserRecord>
  UnboundBindings: number
  OpenSignIn: string
  SignedIn: Array<{ Email: string; Issuer: string; LastSeen: string }>
}

const roleOf = (o: Record<string, unknown>): Role => ({
  name: str(o.name),
  description: str(o.description),
  permissions: strings(o.permissions)
})

const bindingOf = (o: Record<string, unknown>): Binding => ({
  kind: str(o.kind),
  role: str(o.role),
  issuer: str(o.issuer),
  subject: str(o.subject),
  email: str(o.email),
  domain: str(o.domain)
})

const policyOf = (v: unknown): Policy | undefined => {
  if (!isObject(v)) return undefined
  return {
    roles: records(v.roles).map(roleOf),
    bindings: records(v.bindings).map(bindingOf),
    defaultRole: optionalString(v.defaultRole)
  }
}

const policyView = (p: Policy | undefined) =>
  p === undefined ? undefined : { Roles: p.roles, Bindings: p.bindings, DefaultRole: p.defaultRole }

/** A policy as the API takes it. */
export const policyValue = (p: Policy): unknown => JSON.parse(policyJSON(p))

export const accessStateOf = (v: unknown): AccessState | undefined => {
  if (!isObject(v)) return undefined
  const c = v.config
  const e = v.emailDelivery
  const prov = isObject(c) && isObject(c.provider) ? c.provider : {}
  return {
    Config: isObject(c)
      ? {
          Origin: str(c.origin),
          Permissions: strings(c.permissions),
          Provider: {
            Kind: str(prov.kind),
            TeamDomain: str(prov.teamDomain),
            Audience: str(prov.audience),
            Registrations: records(prov.registrations).map((g) => ({
              Kind: str(g.kind),
              ID: str(g.id),
              Name: str(g.name),
              Issuer: str(g.issuer),
              ClientID: str(g.clientId),
              ClientAuthentication: str(g.clientAuthentication)
            }))
          }
        }
      : undefined,
    EmailDelivery: isObject(e)
      ? {
          Host: str(e.host),
          Port: num(e.port),
          Security: str(e.security),
          Authentication: str(e.authentication),
          From: str(e.from)
        }
      : undefined,
    Policy: policyView(policyOf(v.policy)),
    policy: policyOf(v.policy),
    PolicyRevision: optionalString(v.policyRevision),
    Roles: records(v.roles).map((o) => ({
      Name: str(o.name),
      Description: str(o.description),
      Permissions: strings(o.permissions),
      Newer: strings(o.newerPermissions)
    })),
    Users: records(v.users).map((o) => ({
      ID: str(o.id),
      Email: str(o.email),
      Status: str(o.status),
      Roles: strings(o.roles),
      Issuer: str(o.issuer),
      CreatedAt: str(o.createdAt),
      UpdatedAt: str(o.updatedAt)
    })),
    UnboundBindings: num(v.unboundBindings),
    OpenSignIn: str(v.openSignIn),
    SignedIn: records(v.signedIn).map((o) => ({
      Email: str(o.email),
      Issuer: str(o.issuer),
      LastSeen: addedText(str(o.lastSeen))
    }))
  }
}

/** One API key, as /_localbase/api-keys lists it. */
export interface APIKey {
  ID: string
  Name: string
  Prefix: string
  Scopes: Array<string>
  CreatedAt: string
  ExpiresAt: string | undefined
  RevokedAt: string | undefined
  /** Who made it: a person's address, another key's id, or words. "" when that isn't recorded or shown. */
  MadeBy: string
  RotatedBy: string
}

const makerText = (v: unknown): string => {
  if (!isObject(v)) return ""
  switch (v.kind) {
    case "person":
      return str(v.email) || str(v.subject) || "someone who signed in"
    case "api-key":
      return "API key " + str(v.keyId)
    case "environment":
      return "the environment’s key"
  }
  return "someone at the LocalBase computer"
}

export const keyStatus = (k: APIKey, now: number = Date.now()): string => {
  if (k.RevokedAt !== undefined) return "Revoked"
  if (k.ExpiresAt === undefined) return "Active"
  const t = parseRFC3339(k.ExpiresAt)
  return t !== undefined && t.getTime() > now ? "Active" : "Expired"
}

export const keyOf = (o: Record<string, unknown>): APIKey => ({
  ID: str(o.id),
  Name: str(o.name),
  Prefix: str(o.prefix),
  Scopes: strings(o.scopes),
  CreatedAt: str(o.createdAt),
  ExpiresAt: optionalString(o.expiresAt),
  RevokedAt: optionalString(o.revokedAt),
  MadeBy: makerText(o.createdBy),
  RotatedBy: makerText(o.rotatedBy)
})

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** "Jan 2, 2006" for an RFC 3339 time, on this computer's calendar. */
export const addedText = (s: string): string => {
  const at = parseRFC3339(s) === undefined ? undefined : new Date(s)
  return at === undefined ? "" : `${MONTHS[at.getMonth()] ?? ""} ${at.getDate()}, ${at.getFullYear()}`
}

/** "today", or the date, for an RFC 3339 time. */
export const dayText = (s: string, now: Date = new Date()): string => {
  const day = addedText(s)
  return day !== "" && day === addedText(now.toISOString()) ? "today" : day
}

/** When each key was last used, from the hourly totals. */
export interface KeyUse {
  readonly last: ReadonlyMap<string, string>
}

export const keyUseOf = (v: unknown): KeyUse => {
  const report = isObject(v) ? v : {}
  const last = new Map<string, string>()
  for (const g of records(report.groups)) {
    if (isObject(g.principal) && g.principal.kind === "api-key") last.set(str(g.principal.id), str(g.lastHour))
  }
  return { last }
}

/**
 * A key's last use in words, or "" when the totals can't tell. A key without one may still have been used:
 * for what isn't counted, while counting was off, or in totals since cleared.
 */
export const lastUseText = (use: KeyUse | undefined, id: string): string => {
  const day = dayText(use?.last.get(id) ?? "")
  if (day !== "") return "Last counted use " + day
  return use === undefined ? "" : "No use counted"
}

/** The signed-in person's verified email, if any. */
export const callerEmail = (p: Auth.Principal): string =>
  p.kind === "browser-session" && p.identity !== undefined ? p.identity.verifiedEmail : ""

export interface RoleOption {
  Name: string
  Description: string
  Checked: boolean
}

export const userViews = (st: AccessState, p: Auth.Principal) => {
  const email = callerEmail(p)
  const out = st.Users.map((usr) => ({
    ...usr,
    Self: email !== "" && sameAddress(email, usr.Email),
    Added: addedText(usr.CreatedAt),
    RoleNames: usr.Roles.join(", "),
    Roles: st.Roles.map((role): RoleOption => ({
      Name: role.Name,
      Description: role.Description,
      Checked: usr.Roles.includes(role.Name)
    }))
  }))
  return out
}

/** Whether there are roles, and this person may see and change what they may do. */
export const managesRoles = (store: Store | undefined, p: Auth.Principal) =>
  store !== undefined && Auth.can(p, "access:read") && Auth.can(p, "access:manage")
    ? Effect.orElseSucceed(hasPolicy(store.sql), () => false)
    : Effect.succeed(false)

export const roleViews = (st: AccessState, p: Auth.Principal) =>
  st.Roles.map((role) => ({
    ...role,
    Picker: pickerGroups(role.Permissions),
    Missing: role.Newer.map((id) => PERMISSION_WORDS.get(id) ?? id).join(", "),
    /** Adds what is missing, for a person who can't: nobody grants what they don't hold. */
    Command: role.Newer.every((id) => Auth.can(p, id)) ? "" : grantCommand(role.Name)
  }))

/** The invite form's roles, with the default role (else the first) ticked. */
export const inviteRoles = (st: AccessState): Array<RoleOption> => {
  const roles = st.Roles
  const pick = st.policy?.defaultRole ?? roles[0]?.Name ?? ""
  return roles.map((role) => ({ Name: role.Name, Description: role.Description, Checked: role.Name === pick }))
}

/** The provider form's values. */
export interface EditView {
  Provider: string
  Origin: string
  TeamDomain: string
  Audience: string
  ID: string
  Name: string
  Issuer: string
  ClientID: string
  PublicClient: boolean
  Existing: boolean
  Editing: boolean
}

export const editRegistration = (st: AccessState, edit: string, posted: string): EditView => {
  const v: EditView = {
    Provider: "cloudflare-access",
    Origin: "",
    TeamDomain: "",
    Audience: "",
    ID: "",
    Name: "",
    Issuer: "",
    ClientID: "",
    PublicClient: false,
    Existing: false,
    Editing: false
  }
  if (st.Config === undefined) return v
  v.Origin = st.Config.Origin
  const prov = st.Config.Provider
  if (prov.Kind === "cloudflare-access") {
    v.TeamDomain = prov.TeamDomain
    v.Audience = prov.Audience
    return v
  }
  if (edit === "") edit = posted
  if (edit === "new") {
    v.Provider = "oidc"
    v.Editing = true
    return v
  }
  for (const reg of prov.Registrations) {
    if (edit === "" || reg.ID === edit) {
      v.Provider = reg.Kind
      v.ID = reg.ID
      v.Name = reg.Name
      v.Issuer = reg.Issuer
      v.ClientID = reg.ClientID
      v.PublicClient = reg.ClientAuthentication === "none"
      v.Existing = true
      v.Editing = edit !== ""
      return v
    }
  }
  return v
}
