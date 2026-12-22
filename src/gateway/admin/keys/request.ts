// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The access management API's request body: exactly the chosen action's fields, each valid, and no others. */
import type { AccessRequest } from "../../../auth/accessChange.ts"
import { type BrowserAccess, decodeRegistration, type Provider, validateAccess } from "../../../auth/access.ts"
import type { Identity } from "../../../auth/decision.ts"
import { decodeEmail, validateEmail } from "../../../auth/email.ts"
import { decodeFields, decodeFirst, decodeList, DecodeError, str, strings } from "../../../auth/decode.ts"
import { validScopes } from "../../../auth/keys.ts"
import { normalizePolicy, PolicyLockoutError, validEmail } from "../../../auth/policy.ts"
import { decodePolicy } from "../../../auth/policyDecode.ts"
import { validOrigin } from "../../../auth/urls.ts"
import { byteLen } from "../../../auth/web.ts"
import { tooDeep } from "../../httpx/encode.ts"
import { isObject } from "../../../shared/guards.ts"

/** The outcome of parsing: a request, or a refusal that may be the policy lockout. */
export type Parsed =
  { readonly ok: true; readonly request: AccessRequest } | { readonly ok: false; readonly lockedOut: boolean }

const refused: Parsed = { ok: false, lockedOut: false }

/** A provider, with no unknown fields. */
const decodeProvider = (v: unknown): Provider => {
  const p = decodeFields(v, { kind: "string", teamDomain: "string", audience: "string", registrations: "any" })
  return {
    kind: str(p, "kind"),
    teamDomain: str(p, "teamDomain"),
    audience: str(p, "audience"),
    registrations: decodeList(p["registrations"], "registrations").map(decodeRegistration)
  }
}

const decodeIdentity = (v: unknown): Identity => {
  const i = decodeFields(v, { issuer: "string", subject: "string", verifiedEmail: "string" })
  return { issuer: str(i, "issuer"), subject: str(i, "subject"), verifiedEmail: str(i, "verifiedEmail") }
}

/** The request's fields, or undefined when the body doesn't decode strictly. */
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
  "upsert-magic-link": "magic-link"
}

/**
 * The request, or a refusal. lockedOut marks the one refusal the API explains: a policy that is invalid
 * only because nobody could manage access with it. The body has already been read as valid JSON.
 */
export const parseAccessRequest = (text: string): Parsed => {
  const req = strictDecode(text)
  if (req === undefined) return refused
  // The members as written; the last of a duplicate wins.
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
