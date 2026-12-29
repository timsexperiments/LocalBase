// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Admin: people and roles, browser access and API keys. Every read and change goes through
 * /_localbase/access-management and /_localbase/api-keys as the signed-in person, so the API's
 * permissions, validation and lockout rules apply. Secrets and invitation links appear once, in the
 * response to the change that made them.
 */
import { Data, Effect, Result } from "effect"
import { marshalIndent } from "../shared/json.ts"
import * as Auth from "../auth/auth.ts"
import * as Usage from "../usage/usage.ts"
import { type Policy, type Role, starterPolicy } from "../auth/policy.ts"
import {
  accessStateOf,
  addedText,
  callerEmail,
  editRegistration,
  formPermissions,
  inviteRoles,
  keyOf,
  keyStatus,
  keyUseOf,
  lastUseText,
  pickerGroups,
  policyValue,
  roleViews,
  userViews
} from "./adminState.ts"
import type { ApiError } from "./api.ts"
import { CONNECT_PRESETS } from "./connect.ts"
import type { Data as PageData, UI } from "./core.ts"
import { type Req, type Res, httpError } from "./http.ts"
import { num, parseInteger, parseJSON, record, records, str } from "./json.ts"

export { addedText }

const ACCESS = "/_localbase/access-management"
const KEYS = "/_localbase/api-keys"
/** The longest usage totals can be kept. */
const YEAR_MS = 365 * 24 * 60 * 60_000
const DEFAULT_PERMISSIONS = ["inference:chat", "models:read"]

/** The sections a principal can open. */
const adminSections = (p: Auth.Principal): Array<string> => [
  ...(Auth.can(p, "access:read") ? ["people", "access"] : []),
  ...(Auth.can(p, "keys:read") ? ["keys"] : [])
]

export const admin = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const p = yield* u.principal(r)
  // Either of two permissions opens the page, so the guard runs only to turn someone away.
  if (!Auth.authenticated(p)) return yield* u.need("access:read", () => Effect.void)(u, r, w)
  if (p.permissions.length === 0) return yield* u.noAccess(r, w, p)
  r.principal = p
  const sections = adminSections(p)
  if (sections.length === 0) {
    return yield* u.refuse(r, w, 403, "forbidden", { Permission: "access:read or keys:read" })
  }
  const asked = r.queryGet("section")
  const section = sections.includes(asked) ? asked : (sections[0] as string)
  yield* u.render(r, w, "admin", yield* adminData(u, r, section, {}))
})

/** Connect's sets of permissions, as the picker's starting points. */
const PRESETS = CONNECT_PRESETS.map((p) => ({ Label: p.Label, Codes: p.Scopes.join(" ") }))

const FORM_OF: Readonly<Record<string, string>> = {
  "save-provider": "provider",
  "configure-email-delivery": "email",
  "test-email-delivery": "email",
  "apply-policy": "policy"
}

/** The Access form to show: the one asked for, or the one whose change was just refused. */
const openForm = (r: Req, refused: boolean): string => {
  if (refused) return FORM_OF[r.postFormValue("action")] ?? ""
  return r.queryGet("edit") !== "" ? "provider" : r.queryGet("form")
}

const getAccess = (u: UI, r: Req) => u.api(r, "GET", ACCESS, undefined, accessStateOf)

const accessData = Effect.fnUntraced(function* (u: UI, r: Req, data: PageData) {
  const st = yield* getAccess(u, r)
  data.State = st
  data.DefaultRole = st.policy?.defaultRole ?? ""
  data.Users = userViews(st, u.caller(r))
  data.RoleViews = roleViews(st, u.caller(r))
  data.InviteRoles = inviteRoles(st)
  if (st.policy !== undefined) data.PolicyJSON = marshalIndent(policyValue(st.policy))
  data.ProviderPerms = pickerGroups(st.Config?.Permissions ?? DEFAULT_PERMISSIONS)
  data.NewRolePerms = pickerGroups(DEFAULT_PERMISSIONS)
  data.Presets = PRESETS
  data.Form = openForm(r, data.Error !== undefined)
  data.Edit = editRegistration(st, r.queryGet("edit"), r.postFormValue("registrationId"))
})

/** When keys were last used, for a person who may see everyone's usage. */
const keyUse = Effect.fnUntraced(function* (u: UI, r: Req) {
  const p = u.caller(r)
  if (u.d.noAuth !== true && !Usage.canSeeAll((perm) => Auth.can(p, perm))) return undefined
  const from = encodeURIComponent(new Date(Date.now() - YEAR_MS).toISOString())
  const path = `/_localbase/usage?scope=all&group=principal&from=${from}`
  return yield* u.api(r, "GET", path, undefined, keyUseOf).pipe(Effect.orElseSucceed(() => undefined))
})

const keyData = Effect.fnUntraced(function* (u: UI, r: Req, data: PageData) {
  const keys = yield* getKeys(u, r)
  data.Presets = PRESETS
  const use = keys.length === 0 ? undefined : yield* keyUse(u, r)
  data.ShowsKeyUse = use !== undefined
  data.Keys = keys.map((k) => ({
    Key: k,
    Status: keyStatus(k),
    Picker: pickerGroups(k.Scopes),
    Created: addedText(k.CreatedAt),
    Expires: addedText(k.ExpiresAt ?? ""),
    LastUse: lastUseText(use, k.ID)
  }))
  data.NewKeyPerms = pickerGroups(DEFAULT_PERMISSIONS)
})

/** What a section shows. */
const adminData = Effect.fnUntraced(function* (u: UI, r: Req, section: string, data: PageData) {
  const p = u.caller(r)
  data.Section = section
  data.Sections = adminSections(p)
  data.CanManageAccess = Auth.can(p, "access:manage")
  data.CanManageKeys = Auth.can(p, "keys:manage")
  const email = callerEmail(p)
  if (email !== "") data.VerifiedEmail = email
  const load = section === "keys" ? keyData(u, r, data) : accessData(u, r, data)
  yield* load.pipe(Effect.catch((e) => Effect.sync(() => (data.LoadError = e.message))))
  return data
})

/** A change the page refuses before asking the API. */
class Refused extends Data.TaggedError("Refused")<{ readonly message: string }> {}

const refuse = (message: string) => Effect.fail(new Refused({ message }))

/** Runs a change and redraws its section with what happened. */
const apply = (
  u: UI,
  r: Req,
  w: Res,
  section: string,
  change: Effect.Effect<PageData, ApiError | Refused>
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const done = yield* Effect.result(change)
    const extra = Result.isSuccess(done) ? done.success : { Error: done.failure.message }
    yield* u.render(r, w, "admin", yield* adminData(u, r, section, extra), "admin-section")
  })

interface Form {
  readonly u: UI
  readonly r: Req
  readonly f: (name: string) => string
}

type Change = Effect.Effect<PageData, ApiError | Refused>

const post = <A = void>({ u, r }: Form, body: PageData, decode?: (v: unknown) => A) =>
  u.api<A>(r, "POST", ACCESS, body, decode)

const postThen = (form: Form, notice: string, body: PageData): Change => Effect.as(post(form, body), { Notice: notice })

/** Edits the current policy and applies it against the revision it was read at. */
const withPolicy = (form: Form, notice: string, change: (p: Policy) => string | undefined): Change =>
  Effect.gen(function* () {
    const st = yield* getAccess(form.u, form.r)
    if (st.policy === undefined) return yield* refuse("Configure an access policy before creating roles.")
    const next: Policy = { ...st.policy, roles: [...st.policy.roles] }
    const problem = change(next)
    if (problem !== undefined) return yield* refuse(problem)
    const expectedPolicyRevision = st.PolicyRevision ?? null
    return yield* postThen(form, notice, { action: "apply-policy", policy: policyValue(next), expectedPolicyRevision })
  })

const revision = (s: string): string | null => (s === "" || s === "null" ? null : s)

/** The registration a provider form describes, as the API's change. */
const providerChange = ({ r, f }: Form): PageData | undefined => {
  const provider = f("provider")
  const base = { origin: f("origin"), permissions: formPermissions(r, "permissions") }
  const registration = { id: f("registrationId"), kind: provider, name: f("registrationName") }
  switch (provider) {
    case "cloudflare-access":
      return {
        ...base,
        action: "configure-cloudflare",
        provider: { audience: f("audience"), kind: provider, teamDomain: f("teamDomain") }
      }
    case "oidc": {
      const clientAuthentication =
        f("publicClient") === "1" ? { kind: "none" } : { clientSecret: f("clientSecret"), kind: "client-secret-basic" }
      const oidc = { ...registration, clientAuthentication, clientId: f("clientId"), issuer: f("issuer") }
      return { ...base, action: "upsert-oidc", registration: oidc }
    }
    case "magic-link":
      return { ...base, action: "upsert-magic-link", registration }
  }
  return undefined
}

const inviteUser = (form: Form): Change =>
  Effect.gen(function* () {
    const { u, r, f } = form
    const state = yield* Effect.option(getAccess(u, r))
    const sendEmail = f("sendEmail") === "1" && state._tag === "Some" && state.value.EmailDelivery !== undefined
    const roles = r.postForm?.has("roles") === true ? r.postFormValues("roles") : null
    const answer = yield* post(form, { action: "invite-user", email: f("email"), roles, sendEmail }, record)
    let Notice = "User invited. Copy the sign-in link."
    if (answer.emailDelivered === true) Notice = "User invited and email sent."
    else if (sendEmail) Notice = "User invited, but email delivery failed. Copy the sign-in link."
    return { InviteURL: str(answer.signInUrl), Notice }
  })

const userChange =
  (notice: (email: string) => string) =>
  (form: Form): Change => {
    const action = form.f("action")
    const email = form.f("email")
    const roles = action === "replace-user-roles" ? { roles: form.r.postFormValues("roles") } : {}
    return postThen(form, notice(email), { action, email, ...roles })
  }

const roleForm = ({ r, f }: Form, name: string): Role => ({
  name,
  description: f("description"),
  permissions: formPermissions(r, "permissions")
})

const ACCESS_CHANGES: Readonly<Record<string, (form: Form) => Change>> = {
  "save-provider": (form) => {
    const body = providerChange(form)
    if (body === undefined) return refuse("Choose a sign-in provider.")
    return postThen(form, "Saved. Restart LocalBase to apply browser access changes.", body)
  },
  "remove-registration": (form) =>
    Effect.map(
      post(form, { action: "remove-registration", registrationId: form.f("registrationId") }, record),
      (answer) => ({
        Notice:
          answer.config === undefined || answer.config === null
            ? "Last registration removed. Browser access will be disabled after restart."
            : "Registration removed. Restart LocalBase to apply the change."
      })
    ),
  "apply-policy": (form) => {
    const policy = parseJSON(form.f("policy"))
    if (policy === undefined) return refuse("The policy is not valid JSON.")
    const expectedPolicyRevision = revision(form.f("revision"))
    const body = { action: "apply-policy", expectedPolicyRevision, policy }
    return postThen(form, "Policy saved. The change is active now.", body)
  },
  "clear-policy": (form) =>
    postThen(form, "Policy cleared. Provider-wide permissions now apply.", {
      action: "clear-policy",
      expectedPolicyRevision: revision(form.f("revision"))
    }),
  "starter-policy": (form) => {
    const email = callerEmail(form.u.caller(form.r))
    if (email === "") {
      return refuse(
        "Your identity provider did not supply a verified email. Configure the policy with Advanced JSON or the CLI."
      )
    }
    const policy = policyValue(starterPolicy(email, ""))
    return postThen(form, "Access policy created. Your verified email has the admin role.", {
      action: "apply-policy",
      expectedPolicyRevision: null,
      policy
    })
  },
  "invite-user": inviteUser,
  "replace-user-roles": userChange((email) => "Roles saved for " + email + "."),
  "enable-user": userChange((email) => email + " enabled."),
  "disable-user": userChange((email) => email + " disabled."),
  "remove-user": (form) => {
    const email = form.f("email")
    return Effect.map(post(form, { action: "remove-user", email }, record), (answer) => {
      const left = record(answer.keysLeft)
      return {
        Notice: email + " removed and signed out.",
        KeysLeft: {
          Email: email,
          Keys: records(left.keys).map(keyOf),
          Count: num(left.count),
          Unknown: num(left.unknownMaker)
        }
      }
    })
  },
  "sign-out-user": (form) => {
    const email = form.f("email")
    return Effect.map(post(form, { action: "sign-out-user", email }, record), (answer) => {
      const n = num(answer.sessionsEnded)
      return { Notice: n === 0 ? email + " wasn’t signed in." : `${email} signed out. Sessions ended: ${n}.` }
    })
  },
  "create-role": (form) => {
    const role = roleForm(form, form.f("name").trim())
    return withPolicy(form, "Role " + role.name + " created.", (p) => void p.roles.push(role))
  },
  "save-role": (form) => {
    const role = roleForm(form, form.f("name"))
    return withPolicy(form, "Role " + role.name + " saved.", (p) => {
      const i = p.roles.findIndex((x) => x.name === role.name)
      if (i < 0) return "No role named " + role.name + "."
      p.roles[i] = role
      return undefined
    })
  },
  "remove-role": (form) => {
    const name = form.f("name")
    return withPolicy(form, "Role " + name + " removed.", (p) => {
      p.roles = p.roles.filter((x) => x.name !== name)
      return undefined
    })
  },
  "default-role": (form) => {
    const name = form.f("name")
    const notice = name === "" ? "Default role cleared." : "Eligible signed-in identities now receive " + name + "."
    return withPolicy(form, notice, (p) => {
      p.defaultRole = name === "" ? undefined : name
      return undefined
    })
  },
  "configure-email-delivery": (form) => {
    const { f } = form
    const authentication =
      f("passwordAuth") === "1"
        ? { kind: "password", password: f("password"), username: f("username") }
        : { kind: "none" }
    const port = parseInteger(f("port")) ?? 0
    const config = { authentication, from: f("from"), host: f("host"), port, security: f("security") }
    return postThen(form, "Email delivery saved.", { action: "configure-email-delivery", config })
  },
  "test-email-delivery": (form) =>
    postThen(form, "Test email sent to " + form.f("to") + ".", { action: "test-email-delivery", to: form.f("to") }),
  "disable-email-delivery": (form) => postThen(form, "Email delivery disabled.", { action: "disable-email-delivery" })
}

/** A people, roles or browser-access change. */
export const adminAccess = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const f = (name: string) => r.postFormValue(name)
  const change = Object.hasOwn(ACCESS_CHANGES, f("action")) ? ACCESS_CHANGES[f("action")] : undefined
  if (change === undefined) return httpError(w, "Bad Request", 400)
  const section = f("section") === "people" ? "people" : "access"
  yield* apply(u, r, w, section, change({ u, r, f }))
})

const KEY_NOTICES: Readonly<Record<string, string>> = {
  create: "API key created. Copy its secret now.",
  rotate: "API key rotated. Copy its new secret now.",
  revoke: "API key revoked.",
  "set-scopes": "Scopes saved."
}

/** The API's change for a key form. */
const keyChange = ({ r, f }: Form): Effect.Effect<PageData, Refused> => {
  const action = f("action")
  if (action !== "create") {
    const scopes = action === "set-scopes" ? { scopes: formPermissions(r, "scopes") } : {}
    return Effect.succeed({ action, keyId: f("keyId"), ...scopes })
  }
  const body = { action, name: f("name"), scopes: formPermissions(r, "scopes") }
  const days = f("expiresDays").trim()
  if (days === "") return Effect.succeed(body)
  const expiresDays = parseInteger(days)
  if (expiresDays === undefined) return refuse("Expiry must be a whole number of days.")
  return Effect.succeed({ ...body, expiresDays })
}

const getKeys = (u: UI, r: Req) => u.api(r, "GET", KEYS, undefined, (v) => records(record(v).keys).map(keyOf))

/** The keys a removed person left, once one of them is revoked: the form names them all. */
const stillLeft = (u: UI, r: Req) =>
  Effect.map(getKeys(u, r), (keys) => {
    const named = r.postFormValues("left")
    const Keys = keys.filter((k) => named.includes(k.ID) && keyStatus(k) === "Active")
    return { Email: r.postFormValue("email"), Keys, Count: Keys.length, Unknown: 0 }
  })

/** Creates, rotates, revokes or rescopes an API key. */
export const adminKeys = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const f = (name: string) => r.postFormValue(name)
  if (!Object.hasOwn(KEY_NOTICES, f("action"))) return httpError(w, "Bad Request", 400)
  const section = f("action") === "revoke" && f("section") === "people" ? "people" : "keys"
  const change = Effect.gen(function* () {
    const body = yield* keyChange({ u, r, f })
    const answer = yield* u.api(r, "POST", KEYS, body, record)
    const secret = str(answer.secret)
    const Notice = KEY_NOTICES[f("action")]
    if (section === "people") return { Notice, KeysLeft: yield* stillLeft(u, r) }
    // The secret is shown once, in this response only.
    return { Notice, ...(secret === "" ? {} : { Secret: secret }) }
  })
  yield* apply(u, r, w, section, change)
})
