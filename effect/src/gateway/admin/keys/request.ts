// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The access management API's request body (internal/gateway/admin/keys/keys.go, parseAccessRequest):
 * read as Go reads it into its struct with DisallowUnknownFields, then checked against the per-action
 * TS schema: exactly the action's fields, each valid.
 */
import {
  type BrowserAccess,
  decodeRegistration,
  type Provider,
  type Registration,
  validateAccess
} from "../../../auth/access.ts"
import type { Identity } from "../../../auth/decision.ts"
import { decodeEmail, type EmailConfig, validateEmail } from "../../../auth/email.ts"
import { decodeFields, decodeFirst, DecodeError, str } from "../../../auth/decode.ts"
import { validScopes } from "../../../auth/keys.ts"
import {
  binding,
  type Binding,
  normalizePolicy,
  type Policy,
  PolicyLockoutError,
  type Role,
  validEmail
} from "../../../auth/policy.ts"
import { validOrigin } from "../../../auth/urls.ts"
import { byteLen } from "../../../auth/web.ts"
import { tooDeep } from "../../httpx/encode.ts"
import { isObject } from "../../../shared/guards.ts"

/** An access management request, as Go's accessRequest holds it. */
export interface AccessRequest {
  action: string
  provider: Provider | undefined
  registration: Registration | undefined
  origin: string
  /** undefined: absent or null (Go's nil slice). */
  permissions: Array<string> | undefined
  registrationId: string
  config: EmailConfig | undefined
  to: string
  email: string
  /** undefined: absent or null (Go's nil slice). */
  roles: Array<string> | undefined
  sendEmail: boolean
  issuer: string
  policy: Policy | undefined
  expectedRevision: string | undefined
  identity: Identity | undefined
}

/** What parseAccessRequest decided: a request, or a refusal that may be the policy lockout. */
export type Parsed =
  { readonly ok: true; readonly request: AccessRequest } | { readonly ok: false; readonly lockedOut: boolean }

const refused: Parsed = { ok: false, lockedOut: false }

const list = (v: unknown, name: string): Array<unknown> => {
  if (v === undefined) return []
  if (!Array.isArray(v)) throw new DecodeError(`${name}: not a list`)
  return v
}

const strings = (v: unknown): Array<string> => (Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : "")) : [])

/** A provider, as Go decodes auth.Provider with DisallowUnknownFields. */
const decodeProvider = (v: unknown): Provider => {
  const p = decodeFields(v, { kind: "string", teamDomain: "string", audience: "string", registrations: "any" })
  return {
    kind: str(p, "kind"),
    teamDomain: str(p, "teamDomain"),
    audience: str(p, "audience"),
    registrations: list(p["registrations"], "registrations").map(decodeRegistration)
  }
}

const decodeRole = (v: unknown): Role => {
  const r = decodeFields(v, { name: "string", description: "string", permissions: "strings" })
  return { name: str(r, "name"), description: str(r, "description"), permissions: strings(r["permissions"]) }
}

const decodeBinding = (v: unknown): Binding => {
  const b = decodeFields(v, {
    kind: "string",
    role: "string",
    issuer: "string",
    subject: "string",
    email: "string",
    domain: "string"
  })
  return binding({
    kind: str(b, "kind"),
    role: str(b, "role"),
    issuer: str(b, "issuer"),
    subject: str(b, "subject"),
    email: str(b, "email"),
    domain: str(b, "domain")
  })
}

/** A policy, as Go decodes auth.Policy with DisallowUnknownFields. */
export const decodePolicy = (v: unknown): Policy => {
  const p = decodeFields(v, { roles: "any", bindings: "any", defaultRole: "string" })
  return {
    roles: list(p["roles"], "roles").map(decodeRole),
    bindings: list(p["bindings"], "bindings").map(decodeBinding),
    defaultRole: typeof p["defaultRole"] === "string" ? p["defaultRole"] : undefined
  }
}

const decodeIdentity = (v: unknown): Identity => {
  const i = decodeFields(v, { issuer: "string", subject: "string", verifiedEmail: "string" })
  return { issuer: str(i, "issuer"), subject: str(i, "subject"), verifiedEmail: str(i, "verifiedEmail") }
}

/** httpx.StrictDecode into accessRequest: undefined where Go's Decode fails. */
const strictDecode = (text: string): AccessRequest | undefined => {
  if (tooDeep(text)) return undefined
  try {
    const f = decodeFields(decodeFirst(text), {
      action: "string",
      provider: "any",
      registration: "any",
      origin: "string",
      permissions: "strings",
      registrationId: "string",
      config: "any",
      to: "string",
      email: "string",
      roles: "strings",
      sendEmail: "bool",
      issuer: "string",
      policy: "any",
      expectedPolicyRevision: "string",
      identity: "any"
    })
    return {
      action: str(f, "action"),
      provider: f["provider"] === undefined ? undefined : decodeProvider(f["provider"]),
      registration: f["registration"] === undefined ? undefined : decodeRegistration(f["registration"]),
      origin: str(f, "origin"),
      permissions: f["permissions"] === undefined ? undefined : strings(f["permissions"]),
      registrationId: str(f, "registrationId"),
      config: f["config"] === undefined ? undefined : decodeEmail(f["config"]),
      to: str(f, "to"),
      email: str(f, "email"),
      roles: f["roles"] === undefined ? undefined : strings(f["roles"]),
      sendEmail: f["sendEmail"] === true,
      issuer: str(f, "issuer"),
      policy: f["policy"] === undefined ? undefined : decodePolicy(f["policy"]),
      expectedRevision: typeof f["expectedPolicyRevision"] === "string" ? f["expectedPolicyRevision"] : undefined,
      identity: f["identity"] === undefined ? undefined : decodeIdentity(f["identity"])
    }
  } catch (e) {
    if (e instanceof DecodeError || e instanceof SyntaxError) return undefined
    throw e
  }
}

/** The fields each action takes, besides "action". */
export const ACCESS_FIELDS: Readonly<Record<string, ReadonlyArray<string>>> = {
  "configure-cloudflare": ["provider", "origin", "permissions"],
  "upsert-oidc": ["registration", "origin", "permissions"],
  "upsert-github": ["registration", "origin", "permissions"],
  "upsert-magic-link": ["registration", "origin", "permissions"],
  "remove-registration": ["registrationId"],
  disable: [],
  "configure-email-delivery": ["config"],
  "disable-email-delivery": [],
  "test-email-delivery": ["to"],
  "invite-user": ["email", "roles", "sendEmail", "issuer"],
  "replace-user-roles": ["email", "roles"],
  "enable-user": ["email"],
  "disable-user": ["email"],
  "remove-user": ["email"],
  "apply-policy": ["policy", "expectedPolicyRevision"],
  "clear-policy": ["expectedPolicyRevision"],
  "test-policy": ["identity"]
}

const REVISION = /^[a-f0-9]{64}$/

const REGISTRATION_KIND: Readonly<Record<string, string>> = {
  "upsert-oidc": "oidc",
  "upsert-github": "github-oauth",
  "upsert-magic-link": "magic-link"
}

/**
 * parseAccessRequest: the request, or a refusal. lockedOut marks the one refusal the API explains: a
 * policy that is invalid only because nobody could manage access with it. The body has already been
 * read as valid JSON.
 */
export const parseAccessRequest = (text: string): Parsed => {
  const req = strictDecode(text)
  if (req === undefined) return refused
  // json.Unmarshal into map[string]json.RawMessage: the members as written (the last of a duplicate).
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return refused
  }
  const members: Record<string, unknown> = isObject(raw) ? raw : {}
  const fields = Object.hasOwn(ACCESS_FIELDS, req.action) ? ACCESS_FIELDS[req.action] : undefined
  if (fields === undefined) return refused
  for (const [k, v] of Object.entries(members)) {
    if (k !== "action" && !fields.includes(k)) return refused
    if (
      v === null &&
      !((req.action === "apply-policy" || req.action === "clear-policy") && k === "expectedPolicyRevision")
    ) {
      return refused
    }
  }
  const has = (k: string) => Object.hasOwn(members, k)
  const revisionOk = () =>
    has("expectedPolicyRevision") && (req.expectedRevision === undefined || REVISION.test(req.expectedRevision))
  switch (req.action) {
    case "configure-cloudflare":
    case "upsert-oidc":
    case "upsert-github":
    case "upsert-magic-link": {
      if (!validOrigin(req.origin) || !has("permissions")) return refused
      if (validScopes(req.permissions ?? []) === undefined) return refused
      let probe: BrowserAccess
      if (req.action === "configure-cloudflare") {
        if (req.provider === undefined || req.provider.kind !== "cloudflare-access") return refused
        probe = { provider: req.provider, origin: req.origin, permissions: req.permissions ?? [] }
      } else {
        if (req.registration === undefined || req.registration.kind !== REGISTRATION_KIND[req.action]) return refused
        probe = {
          provider: { kind: "direct", teamDomain: "", audience: "", registrations: [req.registration] },
          origin: req.origin,
          permissions: req.permissions ?? []
        }
      }
      if (validateAccess(probe) !== undefined) return refused
      break
    }
    case "remove-registration":
      if (req.registrationId === "" || byteLen(req.registrationId) > 64) return refused
      break
    case "configure-email-delivery":
      if (req.config === undefined || validateEmail(req.config) !== undefined) return refused
      break
    case "test-email-delivery":
      if (validEmail(req.to) === "") return refused
      break
    case "invite-user":
    case "replace-user-roles":
    case "enable-user":
    case "disable-user":
    case "remove-user":
      if (
        validEmail(req.email) === "" ||
        (req.action === "invite-user" && (req.roles ?? []).length === 0) ||
        ((req.action === "invite-user" || req.action === "replace-user-roles") && req.roles === undefined)
      ) {
        return refused
      }
      break
    case "apply-policy": {
      if (req.policy === undefined || !revisionOk()) return refused
      // The policy itself is normalized, not a copy: what follows (the issuer binding, its refusals'
      // words, the lockout check) judges it as it will be stored.
      const invalid = normalizePolicy(req.policy)
      if (invalid instanceof PolicyLockoutError) return { ok: false, lockedOut: true }
      if (invalid !== undefined) return refused
      break
    }
    case "clear-policy":
      // Null when no policy is stored: clearing nothing succeeds, and changes nothing.
      if (!revisionOk()) return refused
      break
    case "test-policy": {
      const id = req.identity
      if (
        id === undefined ||
        id.issuer === "" ||
        id.subject === "" ||
        byteLen(id.subject) > 512 ||
        (id.verifiedEmail !== "" && validEmail(id.verifiedEmail) === "")
      ) {
        return refused
      }
      break
    }
  }
  return { ok: true, request: req }
}
