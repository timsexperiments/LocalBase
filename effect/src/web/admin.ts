// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Admin (admin.go): people and roles, browser access and API keys. Every read and change goes
 * through /_localbase/access-management and /_localbase/api-keys as the signed-in person, so the
 * API's permissions, validation and lockout rules apply; the page renders and confirms. Secrets
 * and invitation links appear once, in the response to the change that made them.
 */
import { Effect } from "effect"
import { marshalIndent } from "../auth/access.ts"
import * as Auth from "../auth/auth.ts"
import { type Binding, type Policy, type Role, policyJSON, starterPolicy } from "../auth/policy.ts"
import { parseRFC3339 } from "../usage/usage.ts"
import { type Data, type UI, parseJSON } from "./core.ts"
import { type Req, type Res, httpError } from "./http.ts"
import { atoi } from "./usage.ts"

/** The permission picker's groups, in order. */
export const PERMISSION_GROUPS: ReadonlyArray<{ readonly Label: string; readonly Prefix: string }> = [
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
export const pickerGroups = (selected: ReadonlyArray<string>): Array<PermGroup> | undefined => {
  const out: Array<PermGroup> = []
  for (const g of PERMISSION_GROUPS) {
    const perms = Auth.PERMISSIONS.filter((p) => p.startsWith(g.Prefix)).map((p) => ({
      ID: p,
      Checked: selected.includes(p)
    }))
    if (perms.length > 0) out.push({ Label: g.Label, Perms: perms })
  }
  return out.length === 0 ? undefined : out
}

/** The known permissions a form checked, in canonical order. */
export const formPermissions = (r: Req, name: string): Array<string> => {
  const got = r.postFormValues(name)
  return Auth.PERMISSIONS.filter((p) => got.includes(p))
}

// ---- the API's answers, decoded as encoding/json would into admin.go's structs

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === "string" ? v : "")
const strs = (v: unknown): Array<string> | undefined =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined
const list = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v.filter(isObject) : [])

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
  Permissions: Array<string> | undefined
}

export interface UserRecord {
  ID: string
  Email: string
  Status: string
  Roles: Array<string> | undefined
  Issuer: string
  CreatedAt: string
  UpdatedAt: string
}

/** What /_localbase/access-management answers (Go's accessState). */
export interface AccessState {
  Config:
    | {
        Origin: string
        Permissions: Array<string> | undefined
        Provider: { Kind: string; TeamDomain: string; Audience: string; Registrations: Array<Registration> | undefined }
      }
    | undefined
  EmailDelivery: { Host: string; Port: number; Security: string; Authentication: string; From: string } | undefined
  /** The policy with Go's field names, for the page. */
  Policy: { Roles: Array<Role>; Bindings: Array<Binding>; DefaultRole: string | undefined } | undefined
  /** The same policy, to change and send back. */
  policy: Policy | undefined
  PolicyRevision: string | undefined
  Roles: Array<RoleView> | undefined
  Users: Array<UserRecord> | undefined
  UnboundBindings: number
  OpenSignIn: string
  SignedIn: Array<{ Email: string; Issuer: string; LastSeen: string }> | undefined
}

const nonEmpty = <A>(a: Array<A>): Array<A> | undefined => (a.length === 0 ? undefined : a)

const roleOf = (o: Record<string, unknown>): Role => ({
  name: str(o.name),
  description: str(o.description),
  permissions: strs(o.permissions) ?? []
})

const bindingOf = (o: Record<string, unknown>): Binding => ({
  kind: str(o.kind),
  role: str(o.role),
  issuer: str(o.issuer),
  subject: str(o.subject),
  email: str(o.email),
  domain: str(o.domain)
})

export const policyOf = (v: unknown): Policy | undefined => {
  if (!isObject(v)) return undefined
  return {
    roles: list(v.roles).map(roleOf),
    bindings: list(v.bindings).map(bindingOf),
    defaultRole: typeof v.defaultRole === "string" ? v.defaultRole : undefined
  }
}

/** A policy as the JSON value Go marshals: field order, kinds' fields, a null default role. */
const policyView = (p: Policy | undefined) =>
  p === undefined ? undefined : { Roles: p.roles, Bindings: p.bindings, DefaultRole: p.defaultRole }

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
          Permissions: strs(c.permissions),
          Provider: {
            Kind: str(prov.kind),
            TeamDomain: str(prov.teamDomain),
            Audience: str(prov.audience),
            Registrations: Array.isArray(prov.registrations)
              ? list(prov.registrations).map((g) => ({
                  Kind: str(g.kind),
                  ID: str(g.id),
                  Name: str(g.name),
                  Issuer: str(g.issuer),
                  ClientID: str(g.clientId),
                  ClientAuthentication: str(g.clientAuthentication)
                }))
              : undefined
          }
        }
      : undefined,
    EmailDelivery: isObject(e)
      ? {
          Host: str(e.host),
          Port: typeof e.port === "number" ? e.port : 0,
          Security: str(e.security),
          Authentication: str(e.authentication),
          From: str(e.from)
        }
      : undefined,
    Policy: policyView(policyOf(v.policy)),
    policy: policyOf(v.policy),
    PolicyRevision: typeof v.policyRevision === "string" ? v.policyRevision : undefined,
    Roles: Array.isArray(v.roles)
      ? list(v.roles).map((o) => ({
          Name: str(o.name),
          Description: str(o.description),
          Permissions: strs(o.permissions)
        }))
      : undefined,
    Users: Array.isArray(v.users)
      ? list(v.users).map((o) => ({
          ID: str(o.id),
          Email: str(o.email),
          Status: str(o.status),
          Roles: strs(o.roles),
          Issuer: str(o.issuer),
          CreatedAt: str(o.createdAt),
          UpdatedAt: str(o.updatedAt)
        }))
      : undefined,
    UnboundBindings: typeof v.unboundBindings === "number" ? v.unboundBindings : 0,
    OpenSignIn: str(v.openSignIn),
    SignedIn: Array.isArray(v.signedIn)
      ? list(v.signedIn).map((o) => ({ Email: str(o.email), Issuer: str(o.issuer), LastSeen: str(o.lastSeen) }))
      : undefined
  }
}

/** One API key, as /_localbase/api-keys lists it. */
export interface APIKey {
  ID: string
  Name: string
  Prefix: string
  Scopes: Array<string> | undefined
  CreatedAt: string
  ExpiresAt: string | undefined
  RevokedAt: string | undefined
}

/** A key's state (TS apiKeyStatus). */
export const keyStatus = (k: APIKey, now: number = Date.now()): string => {
  if (k.RevokedAt !== undefined) return "Revoked"
  if (k.ExpiresAt === undefined) return "Active"
  const t = parseRFC3339(k.ExpiresAt)
  if (t !== undefined && t.getTime() > now) return "Active"
  return "Expired"
}

const keyOf = (o: Record<string, unknown>): APIKey => ({
  ID: str(o.id),
  Name: str(o.name),
  Prefix: str(o.prefix),
  Scopes: strs(o.scopes),
  CreatedAt: str(o.createdAt),
  ExpiresAt: typeof o.expiresAt === "string" ? o.expiresAt : undefined,
  RevokedAt: typeof o.revokedAt === "string" ? o.revokedAt : undefined
})

/** The admin sections a principal can open (TS administrationSections). */
export const adminSections = (p: Auth.Principal): Array<string> => {
  const out: Array<string> = []
  if (Auth.can(p, "access:read")) out.push("people", "access")
  if (Auth.can(p, "keys:read")) out.push("keys")
  return out
}

export const admin = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const p = yield* u.principal(r)
    if (!Auth.authenticated(p)) {
      yield* u.need("access:read", () => Effect.void)(u, r, w) // the sign-in flow
      return
    }
    if (p.permissions.length === 0) {
      yield* u.noAccess(r, w, p)
      return
    }
    const sections = adminSections(p)
    if (sections.length === 0) {
      w.writeHeader(403)
      yield* u.render(r, w, "forbidden", { Permission: "access:read or keys:read" })
      return
    }
    r.principal = p
    // Keep the page out of caches and the back/forward cache: it can show a one-time secret.
    w.headers.set("Cache-Control", "no-store")
    let section = r.queryGet("section")
    if (!sections.includes(section)) section = sections[0] as string
    yield* u.render(r, w, "admin", yield* adminData(u, r, section, {}))
  })

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** Go's t.Format("Jan 2, 2006") of an RFC 3339 time, in the time's own offset. */
export const addedText = (s: string): string => {
  if (parseRFC3339(s) === undefined) return ""
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s)
  if (m === null) return ""
  return `${MONTHS[Number(m[2]) - 1] ?? ""} ${Number(m[3])}, ${m[1]}`
}

/** adminData loads what a section shows. */
export const adminData = (u: UI, r: Req, section: string, data: Data) =>
  Effect.gen(function* () {
    const p = u.caller(r)
    data.Section = section
    data.Sections = adminSections(p)
    data.CanManageAccess = Auth.can(p, "access:manage")
    data.CanManageKeys = Auth.can(p, "keys:manage")
    const email = callerEmail(p)
    if (email !== "") data.VerifiedEmail = email
    switch (section) {
      case "people":
      case "access": {
        const res = yield* u.apiCall(r, "GET", "/_localbase/access-management", undefined, accessStateOf)
        const st = res.value
        if (res.msg !== "" || st === undefined) {
          data.LoadError = res.msg
          break
        }
        data.DefaultRole = ""
        data.State = st
        data.Users = userViews(st, p)
        data.RoleViews = roleViews(st)
        data.InviteRoles = inviteRoles(st)
        if (st.policy?.defaultRole !== undefined) data.DefaultRole = st.policy.defaultRole
        if (st.policy !== undefined) data.PolicyJSON = marshalIndent(policyValue(st.policy))
        data.ProviderPerms = pickerGroups(
          st.Config !== undefined ? (st.Config.Permissions ?? []) : ["inference:chat", "models:read"]
        )
        data.NewRolePerms = pickerGroups(["inference:chat", "models:read"])
        data.Edit = editRegistration(st, r.queryGet("edit"), r.postFormValue("registrationId"))
        break
      }
      case "keys": {
        const res = yield* u.apiCall(r, "GET", "/_localbase/api-keys", undefined, (v) =>
          isObject(v) ? list(v.keys).map(keyOf) : undefined
        )
        if (res.msg !== "" || res.value === undefined) {
          data.LoadError = res.msg
          break
        }
        const keys = res.value.map((k) => ({ Key: k, Status: keyStatus(k), Picker: pickerGroups(k.Scopes ?? []) }))
        data.Keys = nonEmpty(keys)
        data.NewKeyPerms = pickerGroups(["inference:chat", "models:read"])
        break
      }
    }
    return data
  })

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
  const out = (st.Users ?? []).map((usr) => ({
    ...usr,
    Self: email !== "" && email.toLowerCase() === usr.Email.toLowerCase(),
    Added: addedText(usr.CreatedAt),
    Roles: nonEmpty(
      (st.Roles ?? []).map((role): RoleOption => ({
        Name: role.Name,
        Description: role.Description,
        Checked: (usr.Roles ?? []).includes(role.Name)
      }))
    )
  }))
  return nonEmpty(out)
}

export const roleViews = (st: AccessState) =>
  nonEmpty((st.Roles ?? []).map((role) => ({ ...role, Picker: pickerGroups(role.Permissions ?? []) })))

/** TS reconcileInviteRoles with nothing chosen yet: the default role, else the first. */
export const inviteRoles = (st: AccessState): Array<RoleOption> | undefined => {
  const roles = st.Roles ?? []
  const pick = st.policy?.defaultRole ?? roles[0]?.Name ?? ""
  return nonEmpty(
    roles.map((role) => ({ Name: role.Name, Description: role.Description, Checked: role.Name === pick }))
  )
}

/** The provider form's values (TS hydrate / editRegistration). */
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
  for (const reg of prov.Registrations ?? []) {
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

/** adminFragment redraws a section after a change. */
const adminFragment = (u: UI, r: Req, w: Res, section: string, extra: Data) =>
  Effect.gen(function* () {
    w.headers.set("Cache-Control", "no-store")
    r.headers.set("HX-Request", "true")
    r.headers.set("HX-Target", "admin-section")
    yield* u.render(r, w, "admin", yield* adminData(u, r, section, extra))
  })

export const revisionValue = (s: string): string | null => (s === "" || s === "null" ? null : s)

/** adminAccess runs a people, roles or browser-access change. */
export const adminAccess = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const f = (k: string) => r.postFormValue(k)
    const action = f("action")
    const section = f("section") === "people" ? "people" : "access"
    const extra: Data = {}
    const done = (notice: string, failure: string) => {
      if (failure !== "") extra.Error = failure
      else extra.Notice = notice
      return adminFragment(u, r, w, section, extra)
    }
    const post = (body: Data) =>
      Effect.map(u.apiCall(r, "POST", "/_localbase/access-management", body), (res) => res.msg)
    // Role changes edit the current policy (TS applyPolicy).
    const withPolicy = (change: (p: Policy) => string | undefined, notice: string) =>
      Effect.gen(function* () {
        const res = yield* u.apiCall(r, "GET", "/_localbase/access-management", undefined, accessStateOf)
        const st = res.value
        if (res.msg !== "" || st === undefined) return yield* done("", res.msg)
        if (st.policy === undefined) return yield* done("", "Configure an access policy before creating roles.")
        const next: Policy = { ...st.policy, roles: [...st.policy.roles] }
        const err = change(next)
        if (err !== undefined) return yield* done("", err)
        const rev = st.PolicyRevision ?? null
        yield* done(
          notice,
          yield* post({ action: "apply-policy", policy: policyValue(next), expectedPolicyRevision: rev })
        )
      })
    switch (action) {
      case "save-provider": {
        const provider = f("provider")
        const body: Data = { origin: f("origin"), permissions: formPermissions(r, "permissions") }
        switch (provider) {
          case "cloudflare-access":
            body.action = "configure-cloudflare"
            body.provider = { audience: f("audience"), kind: provider, teamDomain: f("teamDomain") }
            break
          case "oidc": {
            const clientAuth =
              f("publicClient") === "1"
                ? { kind: "none" }
                : { clientSecret: f("clientSecret"), kind: "client-secret-basic" }
            body.action = "upsert-oidc"
            body.registration = {
              clientAuthentication: clientAuth,
              clientId: f("clientId"),
              id: f("registrationId"),
              issuer: f("issuer"),
              kind: provider,
              name: f("registrationName")
            }
            break
          }
          case "github-oauth":
            body.action = "upsert-github"
            body.registration = {
              clientId: f("clientId"),
              clientSecret: f("clientSecret"),
              id: f("registrationId"),
              kind: provider,
              name: f("registrationName")
            }
            break
          case "magic-link":
            body.action = "upsert-magic-link"
            body.registration = { id: f("registrationId"), kind: provider, name: f("registrationName") }
            break
          default:
            yield* done("", "Choose a sign-in provider.")
            return
        }
        yield* done("Saved. Restart LocalBase to apply browser access changes.", yield* post(sorted(body)))
        return
      }
      case "remove-registration": {
        const res = yield* u.apiCall(
          r,
          "POST",
          "/_localbase/access-management",
          { action: "remove-registration", registrationId: f("registrationId") },
          (v) => (isObject(v) ? v : v === null ? {} : undefined)
        )
        const config = res.value?.config
        const notice =
          config === undefined || config === null
            ? "Last registration removed. Browser access will be disabled after restart."
            : "Registration removed. Restart LocalBase to apply the change."
        yield* done(notice, res.msg)
        return
      }
      case "apply-policy": {
        const parsed = parseJSON(f("policy"))
        if (!parsed.ok) {
          yield* done("", "The policy is not valid JSON.")
          return
        }
        yield* done(
          "Policy saved. The change is active now.",
          yield* post({
            action: "apply-policy",
            expectedPolicyRevision: revisionValue(f("revision")),
            policy: parsed.value
          })
        )
        return
      }
      case "clear-policy":
        yield* done(
          "Policy cleared. Provider-wide permissions now apply.",
          yield* post({ action: "clear-policy", expectedPolicyRevision: revisionValue(f("revision")) })
        )
        return
      case "starter-policy": {
        const email = callerEmail(u.caller(r))
        if (email === "") {
          yield* done(
            "",
            "Your identity provider did not supply a verified email. Configure the policy with Advanced JSON or the CLI."
          )
          return
        }
        yield* done(
          "Access policy created. Your verified email has the admin role.",
          yield* post({
            action: "apply-policy",
            expectedPolicyRevision: null,
            policy: policyValue(starterPolicy(email, ""))
          })
        )
        return
      }
      case "invite-user": {
        const st = yield* u.apiCall(r, "GET", "/_localbase/access-management", undefined, accessStateOf)
        const send = f("sendEmail") === "1" && st.value?.EmailDelivery !== undefined // TS shouldSendInvitationEmail
        const roles = r.postForm?.has("roles") === true ? r.postFormValues("roles") : null
        const res = yield* u.apiCall(
          r,
          "POST",
          "/_localbase/access-management",
          { action: "invite-user", email: f("email"), roles, sendEmail: send },
          (v) => (isObject(v) ? v : v === null ? {} : undefined)
        )
        if (res.msg === "") extra.InviteURL = str(res.value?.signInUrl)
        let notice = "User invited. Copy the sign-in link."
        if (res.value?.emailDelivered === true) notice = "User invited and email sent."
        else if (send) notice = "User invited, but email delivery failed. Copy the sign-in link."
        yield* done(notice, res.msg)
        return
      }
      case "replace-user-roles":
      case "enable-user":
      case "disable-user":
      case "remove-user": {
        const email = f("email")
        const body: Data = { action, email }
        if (action === "replace-user-roles") body.roles = r.postFormValues("roles")
        const notice = {
          "remove-user": email + " removed.",
          "replace-user-roles": "Roles saved for " + email + ".",
          "enable-user": email + " enabled.",
          "disable-user": email + " disabled."
        }[action]
        yield* done(notice, yield* post(body))
        return
      }
      case "create-role": {
        const role: Role = {
          name: f("name").trim(),
          description: f("description"),
          permissions: formPermissions(r, "permissions")
        }
        yield* withPolicy(
          (p) => {
            p.roles.push(role)
            return undefined
          },
          "Role " + role.name + " created."
        )
        return
      }
      case "save-role": {
        const role: Role = {
          name: f("name"),
          description: f("description"),
          permissions: formPermissions(r, "permissions")
        }
        yield* withPolicy(
          (p) => {
            const i = p.roles.findIndex((x) => x.name === role.name)
            if (i < 0) return "No role named " + role.name + "."
            p.roles[i] = role
            return undefined
          },
          "Role " + role.name + " saved."
        )
        return
      }
      case "remove-role": {
        const name = f("name")
        yield* withPolicy(
          (p) => {
            p.roles = p.roles.filter((x) => x.name !== name)
            return undefined
          },
          "Role " + name + " removed."
        )
        return
      }
      case "default-role": {
        const name = f("name")
        const notice = name === "" ? "Default role cleared." : "Eligible signed-in identities now receive " + name + "."
        yield* withPolicy((p) => {
          p.defaultRole = name === "" ? undefined : name
          return undefined
        }, notice)
        return
      }
      case "configure-email-delivery": {
        const port = atoi(f("port")) ?? 0
        const authn =
          f("passwordAuth") === "1"
            ? { kind: "password", password: f("password"), username: f("username") }
            : { kind: "none" }
        yield* done(
          "Email delivery saved.",
          yield* post({
            action,
            config: { authentication: authn, from: f("from"), host: f("host"), port, security: f("security") }
          })
        )
        return
      }
      case "test-email-delivery":
        yield* done("Test email sent to " + f("to") + ".", yield* post({ action, to: f("to") }))
        return
      case "disable-email-delivery":
        yield* done("Email delivery disabled.", yield* post({ action }))
        return
      default:
        httpError(w, "Bad Request", 400)
    }
  })

/** Go marshals a map with its keys sorted. */
const sorted = (o: Data): Data => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))

/** adminKeys creates, rotates, revokes or rescopes an API key. */
export const adminKeys = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const f = (k: string) => r.postFormValue(k)
    const action = f("action")
    const extra: Data = {}
    let body: Data
    let notice: string
    switch (action) {
      case "create": {
        body = { action: "create", name: f("name"), scopes: formPermissions(r, "scopes") }
        const days = f("expiresDays").trim()
        if (days !== "") {
          const n = atoi(days)
          if (n === undefined) {
            extra.Error = "Expiry must be a whole number of days."
            yield* adminFragment(u, r, w, "keys", extra)
            return
          }
          body.expiresDays = n
        }
        notice = "API key created. Copy its secret now."
        break
      }
      case "rotate":
        body = { action: "rotate", keyId: f("keyId") }
        notice = "API key rotated. Copy its new secret now."
        break
      case "revoke":
        body = { action: "revoke", keyId: f("keyId") }
        notice = "API key revoked."
        break
      case "set-scopes":
        body = { action: "set-scopes", keyId: f("keyId"), scopes: formPermissions(r, "scopes") }
        notice = "Scopes saved."
        break
      default:
        httpError(w, "Bad Request", 400)
        return
    }
    const res = yield* u.apiCall(r, "POST", "/_localbase/api-keys", sorted(body), (v) =>
      isObject(v) ? v : v === null ? {} : undefined
    )
    if (res.msg !== "") extra.Error = res.msg
    else {
      extra.Notice = notice
      const secret = str(res.value?.secret)
      if (secret !== "") extra.Secret = secret // shown once, in this response only
    }
    yield* adminFragment(u, r, w, "keys", extra)
  })
