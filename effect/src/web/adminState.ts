// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The admin page's reading of the API's answers, and the views its template draws. */
import * as Auth from "../auth/auth.ts"
import { type Binding, type Policy, type Role, policyJSON } from "../auth/policy.ts"
import { isObject } from "../shared/guards.ts"
import { parseRFC3339 } from "../usage/usage.ts"
import type { Req } from "./http.ts"
import { num, optionalString, records, str, strings } from "./json.ts"

/** The permission picker's groups, in order. */
const PERMISSION_GROUPS: ReadonlyArray<{ readonly Label: string; readonly Prefix: string }> = [
  { Label: "Inference", Prefix: "inference:" },
  { Label: "Models", Prefix: "models:" },
  { Label: "Configuration", Prefix: "configuration:" },
  { Label: "API keys", Prefix: "keys:" },
  { Label: "Browser access", Prefix: "access:" },
  { Label: "Sessions", Prefix: "sessions:" },
  { Label: "System", Prefix: "system:" }
]

export interface PermGroup {
  Label: string
  Perms: Array<{ ID: string; Checked: boolean }>
}

/** The picker with a selection. */
export const pickerGroups = (selected: ReadonlyArray<string>): Array<PermGroup> => {
  const out: Array<PermGroup> = []
  for (const g of PERMISSION_GROUPS) {
    const perms = Auth.PERMISSIONS.filter((p) => p.startsWith(g.Prefix)).map((p) => ({
      ID: p,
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
      Permissions: strings(o.permissions)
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
      LastSeen: str(o.lastSeen)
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
}

/** A key's state. */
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
  RevokedAt: optionalString(o.revokedAt)
})

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** "Jan 2, 2006" for an RFC 3339 time, in the time's own offset. */
export const addedText = (s: string): string => {
  const m = parseRFC3339(s) === undefined ? null : /^(\d{4})-(\d{2})-(\d{2})/.exec(s)
  return m === null ? "" : `${MONTHS[Number(m[2]) - 1] ?? ""} ${Number(m[3])}, ${m[1]}`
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
    Self: email !== "" && email.toLowerCase() === usr.Email.toLowerCase(),
    Added: addedText(usr.CreatedAt),
    Roles: st.Roles.map((role): RoleOption => ({
      Name: role.Name,
      Description: role.Description,
      Checked: usr.Roles.includes(role.Name)
    }))
  }))
  return out
}

export const roleViews = (st: AccessState) =>
  st.Roles.map((role) => ({ ...role, Picker: pickerGroups(role.Permissions) }))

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
