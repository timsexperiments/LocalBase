// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The admin APIs for keys and access (internal/gateway/admin/keys/keys.go, management-http.ts):
 * /_localbase/api-keys, /_localbase/access-management and /_localbase/hf-token.
 *
 * Each handler reads the request from `HttpServerRequest` and answers an `HttpServerResponse`; it never
 * fails. Who the request is from is `Options.caller`, which the gateway gives.
 */
import { Data, Effect, Semaphore } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { type BrowserAccess, accessSummary, disableAccess, loadAccess, saveAccess } from "../../../auth/access.ts"
import { planCloudflare, planRegistration, planRemoveRegistration } from "../../../auth/accessPlans.ts"
import { authenticated, can, canonical, type Principal } from "../../../auth/auth.ts"
import { KeyCaller } from "../../../auth/authority.ts"
import type { Browser } from "../../../auth/browser.ts"
import type { Identity } from "../../../auth/decision.ts"
import { disableEmail, type EmailConfig, emailSummary, loadEmail, saveEmail } from "../../../auth/email.ts"
import { checkDisableEmail, emailChanged, requireEmail, sendTestEmail } from "../../../auth/emailPlans.ts"
import { activeKey, ERR_SELF_RECORD, type Guard, loadGuard } from "../../../auth/guard.ts"
import { countUnbound, inviteIssuer, issuersOf, openSignIn, unboundTotal } from "../../../auth/issuers.ts"
import { publicKey, validScopes } from "../../../auth/keys.ts"
import {
  AccessError,
  clonePolicy,
  normalizePolicy,
  type Policy,
  POLICY_LOCKOUT_MESSAGE,
  policyJSON,
  revision
} from "../../../auth/policy.ts"
import { preparePolicy, ProviderNotConfiguredError, testPolicy } from "../../../auth/policyPlans.ts"
import { applyPolicy, clearPolicy, loadPolicy } from "../../../auth/policyStore.ts"
import { invitationSignIn, sendInvitation } from "../../../auth/userPlans.ts"
import {
  inviteUser,
  listUsers,
  removeUser,
  replaceUserRoles,
  setUserStatus,
  signedIn,
  type User,
  userValue
} from "../../../auth/users.ts"
import { byteLen } from "../../../auth/web.ts"
import { acquireOperation } from "../../../lease/lease.ts"
import { trimWhitespace } from "../../../obs/otlpconfig.ts"
import type { Config } from "../../../store/config.ts"
import type { Store } from "../../../store/handle.ts"
import {
  type APIKey,
  apiKeyById,
  createAPIKey,
  listAPIKeys,
  revokeAPIKey,
  rotateAPIKey,
  setAPIKeyScopes
} from "../../../store/keys.ts"
import * as ApiError from "../../httpx/errors.ts"
import {
  managementError,
  managementErrorMessage,
  managementFailureResponse,
  noStore,
  onlyFields,
  readManagement,
  strictDecode
} from "../../httpx/management.ts"
import { unchanged } from "../../httpx/unchanged.ts"
import { bare, goMap } from "../respond.ts"
import { hfToken, type HFOptions } from "./hf.ts"
import { type AccessRequest, parseAccessRequest } from "./request.ts"

type Request = HttpServerRequest.HttpServerRequest
type Response = HttpServerResponse.HttpServerResponse

/** The running LLM manager's configuration, which downloads read the Hugging Face token from. */
export interface LLMConfig {
  config(): Config
  setConfig(cfg: Config): void
}

/** What Handler needs from the gateway. */
export interface Options extends HFOptions {
  readonly store: Store
  /** Holds the access policy and the Hugging Face token's lease. */
  readonly rootDir: string
  /** Told a new Hugging Face token, for its downloads; undefined when there is none. */
  readonly llm?: LLMConfig | undefined
  /** Browser sign-in (undefined: off). Saving access settings needs a restart, so it doesn't change while the gateway runs. */
  readonly browser?: Browser | undefined
  /** Who a request is from. */
  readonly caller: Effect.Effect<Principal, never, Request>
}

/** A key that stopped working after its request was authenticated. */
class CallerGone extends Data.TaggedError("CallerGone")<{}> {}

/** The management error code and status of each domain error code. */
const DOMAIN: Readonly<Record<string, readonly [string, number]>> = {
  "policy-not-configured": ["policy_not_configured", 409],
  "managed-user-not-found": ["managed_user_not_found", 404],
  "managed-user-exists": ["managed_user_exists", 409],
  "role-not-found": ["role_not_found", 400],
  "policy-conflict": ["policy_conflict", 409],
  "policy-revision-conflict": ["policy_revision_conflict", 409],
  "would-lock-out-admins": ["would_lock_out_admins", 409],
  "exceeds-caller-permissions": ["exceeds_caller_permissions", 403],
  "exceeds-caller-expiry": ["exceeds_caller_expiry", 403],
  "issuer-required": ["issuer_required", 400],
  "issuer-unknown": ["issuer_unknown", 400]
}

/** Rules of this gateway: the error carries its own explanation. */
const EXPLAINED = new Set([
  "would-lock-out-admins",
  "exceeds-caller-permissions",
  "exceeds-caller-expiry",
  "issuer-required",
  "issuer-unknown"
])

/** domainError: the answer for an auth.AccessError, or undefined for any other failure. */
export const domainError = (err: unknown): Response | undefined => {
  if (!(err instanceof AccessError)) return undefined
  const mapped = DOMAIN[err.code]
  // Go indexes a zero entry here and panics; every code the auth package makes is listed.
  if (mapped === undefined) return managementError(400, "validation_failed")
  const [code, status] = mapped
  if (EXPLAINED.has(err.code)) return managementErrorMessage(status, code, err.message)
  return managementError(status, code)
}

const unavailable = (service: string) => ApiError.toResponse(ApiError.serviceUnavailable(service))

/** httpx's answer to an unauthenticated management call: the 503 of a failed lookup, or 401 invalid_api_key. */
const notSignedIn = Effect.map(ApiError.lookupFailure, (e) =>
  e === undefined ? managementError(401, "invalid_api_key") : ApiError.toResponse(e)
)

const methodNotAllowed = () => bare(405, { allow: "GET, POST" })

/** A policy as json.Marshal writes it, as a value to put in a response. */
const policyValue = (p: Policy): unknown => JSON.parse(policyJSON(p))

const usersValue = (users: ReadonlyArray<User>) => users.map(userValue)

const KEY_FIELDS: Readonly<Record<string, ReadonlyArray<string>>> = {
  create: ["name", "expiresDays", "scopes"],
  rotate: ["keyId"],
  revoke: ["keyId"],
  "set-scopes": ["keyId", "scopes"]
}

/** The key and access APIs, and the Hugging Face token, for one gateway. */
export class Handler {
  /**
   * Held from the checks on a change to keys or access through its write: each check reads state the
   * other changes can alter.
   */
  private readonly adminMu = Semaphore.makeUnsafe(1)
  /** Runs after those checks, before the write (tests only). */
  beforeAdminWrite: Effect.Effect<void> | undefined = undefined

  constructor(readonly opts: Options) {}

  private readonly beforeWrite = Effect.suspend(() => this.beforeAdminWrite ?? Effect.void)

  /**
   * What the caller holds now, with adminMu held. A key or a role can change between authenticating a
   * request and acting on it, and the change that wins that race may be the one taking this caller's
   * permissions away.
   */
  private adminCaller(p: Principal): Effect.Effect<KeyCaller, CallerGone | { readonly _tag: string }> {
    const opts = this.opts
    return Effect.gen(function* () {
      if (p.kind === "api-key") {
        const k = yield* apiKeyById(opts.store.sql, p.id).pipe(
          Effect.catchTag("KeyNotFoundError", () => Effect.fail(new CallerGone()))
        )
        if (!activeKey(k)) return yield* new CallerGone()
        return new KeyCaller(canonical(k.scopes), k)
      }
      const browser = opts.browser
      if (p.kind === "browser-session" && p.identity !== undefined && browser !== undefined && browser.enabled()) {
        return new KeyCaller((yield* browser.authorize(p.identity)).permissions)
      }
      return new KeyCaller(p.permissions)
    })
  }

  // --- api keys -----------------------------------------------------------------------

  /** /_localbase/api-keys: GET lists the keys (keys:read), POST changes one (keys:manage). */
  readonly apiKeys: Effect.Effect<Response, never, Request> = Effect.gen({ self: this }, function* () {
    const p = yield* this.opts.caller
    if (!authenticated(p)) return yield* notSignedIn
    const request = yield* HttpServerRequest.HttpServerRequest
    const sql = this.opts.store.sql
    if (request.method === "GET") {
      if (!can(p, "keys:read")) return managementError(403, "insufficient_permissions")
      const keys = yield* Effect.result(listAPIKeys(sql))
      if (keys._tag === "Failure") return unavailable("Key management")
      return noStore(200, { keys: keys.success.map(publicKey) })
    }
    if (request.method !== "POST") return methodNotAllowed()
    if (!can(p, "keys:manage")) return managementError(403, "insufficient_permissions")
    const read = yield* Effect.result(readManagement)
    if (read._tag === "Failure") return managementFailureResponse(read.failure)
    const body = read.success
    const fields = strictDecode(body, {
      action: "string",
      name: "string",
      expiresDays: "any",
      scopes: "strings",
      keyId: "string"
    })
    // *float64: anything but a number fails the decode.
    if (fields === undefined || (fields["expiresDays"] !== undefined && typeof fields["expiresDays"] !== "number")) {
      return managementError(400, "validation_failed")
    }
    const action = typeof fields["action"] === "string" ? fields["action"] : ""
    const name = typeof fields["name"] === "string" ? fields["name"] : undefined
    const expiresDays = typeof fields["expiresDays"] === "number" ? fields["expiresDays"] : undefined
    const rawScopes = Array.isArray(fields["scopes"]) ? (fields["scopes"] as Array<string>) : undefined
    const hasKeyId = typeof fields["keyId"] === "string"
    const keyId = hasKeyId ? (fields["keyId"] as string) : ""
    let valid: boolean
    switch (action) {
      case "create":
        valid =
          name !== undefined &&
          trimWhitespace(name) !== "" &&
          byteLen(name) <= 128 &&
          rawScopes !== undefined &&
          !hasKeyId &&
          (expiresDays === undefined || (Number.isInteger(expiresDays) && expiresDays >= 1 && expiresDays <= 3650))
        break
      case "rotate":
      case "revoke":
        valid =
          keyId !== "" &&
          byteLen(keyId) <= 128 &&
          name === undefined &&
          rawScopes === undefined &&
          expiresDays === undefined
        break
      case "set-scopes":
        valid =
          keyId !== "" &&
          byteLen(keyId) <= 128 &&
          rawScopes !== undefined &&
          name === undefined &&
          expiresDays === undefined
        break
      default:
        valid = false
    }
    valid = valid && onlyFields(body, ...(Object.hasOwn(KEY_FIELDS, action) ? (KEY_FIELDS[action] ?? []) : []))
    let scopes: Array<string> = []
    if (valid && rawScopes !== undefined) {
      const checked = validScopes(rawScopes)
      if (checked === undefined) valid = false
      else scopes = checked
    }
    if (!valid) return managementError(400, "validation_failed")
    // From the checks to the write, nothing else changes keys or access.
    return yield* this.adminMu.withPermits(1)(
      this.keyChange(p, action, name ?? "", keyId, scopes, expiresDays === undefined ? 0 : Math.trunc(expiresDays))
    )
  })

  private keyChange(
    p: Principal,
    action: string,
    name: string,
    keyId: string,
    scopes: ReadonlyArray<string>,
    days: number
  ): Effect.Effect<Response> {
    const self = this
    const opts = this.opts
    const sql = opts.store.sql
    return Effect.gen(function* () {
      const held = yield* Effect.result(self.adminCaller(p))
      if (held._tag === "Failure") {
        return held.failure instanceof CallerGone
          ? managementError(401, "invalid_api_key")
          : unavailable("Key management")
      }
      const caller = held.success
      if (!caller.holds.includes("keys:manage")) return managementError(403, "insufficient_permissions")
      let target: APIKey | undefined
      if (action !== "create") {
        const found = yield* Effect.result(apiKeyById(sql, keyId))
        if (found._tag === "Failure") {
          // A key that can't be read may still be there.
          return found.failure._tag === "KeyNotFoundError"
            ? managementError(404, "key_not_found")
            : unavailable("Key management")
        }
        target = found.success
      }
      let refused: AccessError | undefined
      if (target === undefined) refused = caller.checkCreate(scopes, days)
      else if (action === "rotate") refused = caller.checkRotate(target)
      else if (action === "revoke") refused = caller.checkRevoke(target)
      else refused = caller.checkSetScopes(target, scopes)
      if (refused !== undefined) return domainError(refused) ?? managementError(400, "validation_failed")
      // Lockout rules (DESIGN §13.6): never the last principal with access:manage.
      if (target !== undefined) {
        const cfg = yield* Effect.result(loadAccess(opts.rootDir))
        if (cfg._tag === "Failure") return unavailable("Key management")
        const g = yield* Effect.result(loadGuard(opts.store, cfg.success))
        if (g._tag === "Failure") return unavailable("Key management")
        const lockout = g.success.checkKeyChange(caller.keyId(), target, action, scopes)
        if (lockout !== undefined) return domainError(lockout) ?? managementError(400, "validation_failed")
      }
      yield* self.beforeWrite
      switch (action) {
        case "create": {
          const made = yield* Effect.result(createAPIKey(sql, name, scopes, days))
          if (made._tag === "Failure") return unavailable("Key management")
          return noStore(201, { key: publicKey(made.success.key), secret: made.success.raw })
        }
        case "rotate": {
          const made = yield* Effect.result(rotateAPIKey(sql, keyId))
          if (made._tag === "Failure") return unavailable("Key management")
          return noStore(200, { key: publicKey(made.success.key), secret: made.success.raw })
        }
        case "revoke": {
          const k = yield* Effect.result(revokeAPIKey(sql, keyId))
          if (k._tag === "Failure") return unavailable("Key management")
          return noStore(200, { key: publicKey(k.success) })
        }
      }
      const k = yield* Effect.result(setAPIKeyScopes(sql, keyId, scopes))
      if (k._tag === "Failure") return unavailable("Key management")
      return noStore(200, { key: publicKey(k.success) })
    })
  }

  // --- access management ------------------------------------------------------------------

  /**
   * /_localbase/access-management: GET reads the access state (access:read); POST changes it
   * (access:manage), or tests a policy (access:read).
   */
  readonly accessManagement: Effect.Effect<Response, never, Request> = Effect.gen({ self: this }, function* () {
    const p = yield* this.opts.caller
    if (!authenticated(p)) return yield* notSignedIn
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.method === "GET") {
      if (!can(p, "access:read")) return managementError(403, "insufficient_permissions")
      return yield* this.accessState
    }
    if (request.method !== "POST") return methodNotAllowed()
    if (!can(p, "access:read") && !can(p, "access:manage")) return managementError(403, "insufficient_permissions")
    const read = yield* Effect.result(readManagement)
    if (read._tag === "Failure") return managementFailureResponse(read.failure)
    const body = read.success
    // Which permission this needs. Anything but a clear test-policy needs the stronger one.
    const required = headAction(body) === "test-policy" ? "access:read" : "access:manage"
    const parsed = parseAccessRequest(body)
    if (!parsed.ok) {
      // The one refusal Admin must explain (DESIGN §13.6 item 12).
      if (parsed.lockedOut) {
        return noStore(400, { error: { code: "validation_failed", message: POLICY_LOCKOUT_MESSAGE } })
      }
      return managementError(400, "validation_failed")
    }
    if (!can(p, required)) return managementError(403, "insufficient_permissions")
    const req = parsed.request
    if (req.action === "test-policy" || req.action === "test-email-delivery") return yield* this.accessChange(p, req)
    const op = req.action === "invite-user" ? "invite browser user" : "update browser access"
    // The lease, then the lock: from the checks to the write, nothing else changes keys or access.
    return yield* Effect.acquireUseRelease(
      Effect.result(acquireOperation(this.opts.rootDir, op)),
      (lease) =>
        lease._tag === "Failure"
          ? Effect.succeed(unavailable("Access management"))
          : this.adminMu.withPermits(1)(this.accessChange(p, req)),
      (lease) => (lease._tag === "Success" ? lease.success.release : Effect.void)
    )
  })

  /** The GET answer. */
  private readonly accessState: Effect.Effect<Response> = Effect.gen({ self: this }, function* () {
    const { store, rootDir } = this.opts
    const state = yield* Effect.result(
      Effect.all({
        cfg: loadAccess(rootDir),
        policy: loadPolicy(store.sql),
        users: listUsers(store),
        email: loadEmail(rootDir)
      })
    )
    if (state._tag === "Failure") return unavailable("Access management")
    const { cfg, policy, users, email } = state.success
    const out: Record<string, unknown> = {
      config: cfg === undefined ? null : accessSummary(cfg),
      policy: policy === undefined ? null : policyValue(policy),
      policyRevision: revision(policy) ?? null,
      users: usersValue(users),
      roles: policy === undefined ? [] : policy.roles,
      emailDelivery: email === undefined ? null : emailSummary(email)
    }
    const open = openSignIn(cfg, policy)
    if (open !== "") out["openSignIn"] = open
    const who = yield* Effect.result(signedIn(store))
    if (who._tag === "Failure") return unavailable("Access management")
    if (who.success.length > 0) {
      out["signedIn"] = who.success.map((s) => {
        const v: Record<string, unknown> = {}
        if (s.email !== "") v["email"] = s.email
        v["issuer"] = s.issuer
        v["lastSeen"] = s.lastSeen
        return v
      })
    }
    if (issuersOf(cfg).length > 0) {
      const left = yield* Effect.result(countUnbound(store.sql))
      if (left._tag === "Failure") return unavailable("Access management")
      if (unboundTotal(left.success) > 0) out["unboundBindings"] = unboundTotal(left.success)
    }
    return noStore(200, goMap(out))
  })

  /** A POST past its permission check: under the lease and lock, unless it only tests. */
  private accessChange(p: Principal, req: AccessRequest): Effect.Effect<Response> {
    const self = this
    const opts = this.opts
    const { store, rootDir } = opts
    const testing = req.action === "test-policy" || req.action === "test-email-delivery"
    return Effect.gen(function* () {
      const loaded = yield* Effect.result(loadAccess(rootDir))
      if (loaded._tag === "Failure") return unavailable("Access management")
      const current = loaded.success
      if (!testing) {
        const held = yield* Effect.result(self.adminCaller(p))
        if (held._tag === "Failure") {
          return held.failure instanceof CallerGone
            ? managementError(401, "invalid_api_key")
            : unavailable("Access management")
        }
        const caller = held.success
        if (!caller.holds.includes("access:manage")) return managementError(403, "insufficient_permissions")
        const g = yield* Effect.result(loadGuard(store, current))
        if (g._tag === "Failure") return unavailable("Access management")
        const refused = prepareAccessChange(g.success, current, caller.holds, p.identity, req)
        if (refused !== undefined) return domainError(refused) ?? managementError(400, "validation_failed")
      }

      // lockout refuses a change that would lock the caller or everyone out of access management (a
      // Go addition; see auth.Guard). It is the answer, or undefined to go ahead.
      const lockout = (email: string, selfRecord: boolean, change: (next: Guard) => void) =>
        Effect.gen(function* () {
          const g = yield* Effect.result(loadGuard(store, current))
          if (g._tag === "Failure") return unavailable("Access management")
          const caller: Identity | undefined = p.kind === "browser-session" ? p.identity : undefined
          if (selfRecord && g.success.isCaller(caller, email)) return domainError(ERR_SELF_RECORD)
          const refused = g.success.checkChange(caller, change)
          if (refused !== undefined) return domainError(refused)
          yield* self.beforeWrite
          return undefined
        })
      // lockout for a change of who can sign in: cfg is the configuration it would leave, or undefined for none.
      const signInLockout = (cfg: BrowserAccess | undefined) =>
        lockout("", false, (next) => {
          next.providerPerms = cfg?.permissions ?? []
          next.issuers = issuersOf(cfg)
        })
      // Email delivery for an action that needs it, or the answer that it can't be had: none
      // configured, or a file that can't be read (with LoadEmail's words).
      const needEmail = Effect.map(Effect.result(requireEmail(rootDir)), (r) =>
        r._tag === "Success"
          ? { email: r.success }
          : r.failure._tag === "EmailLoadError"
            ? { answer: managementErrorMessage(409, "email_delivery_unreadable", r.failure.message) }
            : { answer: managementError(409, "email_delivery_not_configured") }
      )
      const configured = (cfg: BrowserAccess) => noStore(200, { config: accessSummary(cfg), restartRequired: true })
      const save = (cfg: BrowserAccess) =>
        Effect.map(Effect.result(saveAccess(rootDir, cfg)), (r) =>
          r._tag === "Failure" ? managementError(400, "validation_failed") : undefined
        )
      // A planned sign-in change: refused if it locks anyone out, else saved.
      const applySignIn = (cfg: BrowserAccess, changed: boolean, answer: () => Response) =>
        Effect.gen(function* () {
          const locked = yield* signInLockout(cfg)
          if (locked !== undefined) return locked
          const failed = yield* save(cfg)
          if (failed !== undefined) return failed
          if (!changed) yield* unchanged
          return answer()
        })

      switch (req.action) {
        case "test-policy": {
          const tested = yield* Effect.result(testPolicy(store, current, req.identity as Identity))
          if (tested._tag === "Failure") {
            return tested.failure instanceof ProviderNotConfiguredError
              ? managementError(409, "provider_not_configured")
              : unavailable("Access management")
          }
          const { decision, policyConfigured } = tested.success
          return noStore(200, {
            matchedRoles: decision.matchedRoles,
            permissions: decision.permissions,
            policyConfigured
          })
        }
        case "test-email-delivery": {
          const need = yield* needEmail
          if ("answer" in need) return need.answer
          const sent = yield* Effect.result(sendTestEmail(need.email, req.to))
          if (sent._tag === "Failure") return managementError(502, "email_delivery_failed")
          return noStore(200, { emailDelivered: true, to: req.to })
        }
        case "invite-user": {
          if (current === undefined) return managementError(409, "provider_not_configured")
          let email: EmailConfig | undefined
          if (req.sendEmail) {
            const need = yield* needEmail
            if ("answer" in need) return need.answer
            email = need.email
          }
          const invited = yield* Effect.result(inviteUser(store, req.email, req.roles ?? [], req.issuer))
          if (invited._tag === "Failure") {
            return domainError(invited.failure) ?? managementError(400, "validation_failed")
          }
          const user = invited.success
          const signIn = invitationSignIn(current)
          let delivered = false
          if (email !== undefined) {
            delivered = (yield* Effect.result(sendInvitation(email, user.email, signIn)))._tag === "Success"
          }
          return noStore(201, { emailDelivered: delivered, signInUrl: signIn, user: userValue(user) })
        }
        case "configure-cloudflare": {
          const provider = req.provider
          const plan = planCloudflare(
            current,
            provider?.teamDomain ?? "",
            provider?.audience ?? "",
            req.origin,
            req.permissions ?? []
          )
          // The parse has checked the same settings, so this is a configuration it can't see.
          if (plan._tag === "Failure") return managementError(400, "validation_failed")
          const { next, changed } = plan.success
          return yield* applySignIn(next, changed, () => configured(next))
        }
        case "upsert-oidc":
        case "upsert-github":
        case "upsert-magic-link": {
          // A magic link needs email delivery. "Only one magic link" is planRegistration's validation
          // below, which gives this route's answer (400 validation_failed) on its own.
          if (req.action === "upsert-magic-link") {
            const need = yield* needEmail
            if ("answer" in need) return need.answer
          }
          if (req.registration === undefined) return managementError(400, "validation_failed")
          const plan = planRegistration(current, req.registration, req.origin, req.permissions ?? [])
          // The merged configuration is invalid (more than 16 registrations, say).
          if (plan._tag === "Failure") return managementError(400, "validation_failed")
          const { next, changed } = plan.success
          return yield* applySignIn(next, changed, () => configured(next))
        }
        case "remove-registration": {
          const plan = planRemoveRegistration(current, req.registrationId)
          // RegistrationNotFoundError, the only refusal it has.
          if (plan._tag === "Failure") return managementError(404, "registration_not_found")
          const { next, disable } = plan.success
          if (disable || next === undefined) {
            // The last one: turn access off rather than save an empty provider.
            const locked = yield* signInLockout(undefined)
            if (locked !== undefined) return locked
            if ((yield* Effect.result(disableAccess(rootDir)))._tag === "Failure") {
              return unavailable("Access management")
            }
            return noStore(200, { config: null, removedRegistrationId: req.registrationId, restartRequired: true })
          }
          return yield* applySignIn(next, true, () =>
            noStore(200, {
              config: accessSummary(next),
              removedRegistrationId: req.registrationId,
              restartRequired: true
            })
          )
        }
        case "disable": {
          const locked = yield* signInLockout(undefined)
          if (locked !== undefined) return locked
          const disabled = yield* Effect.result(disableAccess(rootDir))
          if (disabled._tag === "Failure") return unavailable("Access management")
          if (!disabled.success) yield* unchanged
          return noStore(200, { disabled: disabled.success, restartRequired: disabled.success })
        }
        case "configure-email-delivery": {
          const config = req.config as EmailConfig
          // A configuration that can't be read counts as changed: the save replaces it.
          const previous = yield* Effect.result(loadEmail(rootDir))
          if ((yield* Effect.result(saveEmail(rootDir, config)))._tag === "Failure") {
            return managementError(400, "validation_failed")
          }
          if (previous._tag === "Success" && !emailChanged(previous.success, config)) yield* unchanged
          return noStore(200, { emailDelivery: emailSummary(config), restartRequired: false })
        }
        case "disable-email-delivery": {
          // A magic link needs it.
          if (checkDisableEmail(current) !== undefined) return managementError(409, "email_delivery_in_use")
          const disabled = yield* Effect.result(disableEmail(rootDir))
          if (disabled._tag === "Failure") return unavailable("Access management")
          if (!disabled.success) yield* unchanged
          return noStore(200, { emailDeliveryDisabled: disabled.success, restartRequired: false })
        }
        case "replace-user-roles":
        case "enable-user":
        case "disable-user":
        case "remove-user": {
          if (req.action !== "enable-user") {
            const locked = yield* lockout(req.email, req.action !== "replace-user-roles", (next) => {
              const u = next.user(req.email)
              if (u === undefined) return
              if (req.action === "replace-user-roles") u.roles = [...(req.roles ?? [])]
              else if (req.action === "disable-user") u.status = "disabled"
              else {
                // The record stays, and a sign-in stays refused for it: bindings don't reach a removed
                // person until they are invited again.
                u.status = "removed"
                u.roles = []
              }
            })
            if (locked !== undefined) return locked
          }
          let done: Effect.Effect<{ readonly user: User; readonly changed: boolean }, unknown>
          switch (req.action) {
            case "replace-user-roles":
              done = replaceUserRoles(store, req.email, req.roles ?? [])
              break
            case "enable-user":
              done = setUserStatus(store, req.email, "active")
              break
            case "disable-user":
              done = setUserStatus(store, req.email, "disabled")
              break
            default:
              // Removing always changes something: a removed person isn't found.
              done = Effect.map(removeUser(store, req.email), (user) => ({ user, changed: true }))
          }
          const r = yield* Effect.result(done)
          if (r._tag === "Failure") return domainError(r.failure) ?? managementError(400, "validation_failed")
          if (!r.success.changed) yield* unchanged
          return noStore(200, { user: userValue(r.success.user) })
        }
        case "apply-policy":
        case "clear-policy": {
          if (req.action === "apply-policy" && current === undefined) {
            return managementError(409, "provider_not_configured")
          }
          const existing = yield* Effect.result(loadPolicy(store.sql))
          if (existing._tag === "Failure") return unavailable("Access management")
          const rev = revision(existing.success)
          if (rev !== req.expectedRevision) return managementError(409, "policy_revision_conflict")
          const locked = yield* lockout("", false, (next) => {
            if (req.action === "clear-policy") {
              // Managed users block clearing (TS refuses with policy_conflict); leave that refusal to clearPolicy.
              if (next.managed() === 0) next.policy = undefined
              return
            }
            // Judge the policy as it will be stored (normalized); an invalid one is left for applyPolicy to reject.
            if (req.policy === undefined) return
            const candidate = clonePolicy(req.policy)
            if (normalizePolicy(candidate) === undefined) next.policy = candidate
          })
          if (locked !== undefined) return locked
          if (req.action === "clear-policy") {
            const cleared = yield* Effect.result(clearPolicy(store))
            if (cleared._tag === "Failure") return domainError(cleared.failure) ?? unavailable("Access management")
            if (!cleared.success) yield* unchanged
            return noStore(200, { cleared: cleared.success, policyRevision: null, restartRequired: false })
          }
          const policy = req.policy as Policy
          const applied = yield* Effect.result(applyPolicy(store, policy))
          if (applied._tag === "Failure") {
            return domainError(applied.failure) ?? managementError(400, "validation_failed")
          }
          const now = revision(policy)
          // The revision is the policy's content, in any order.
          if (rev !== undefined && rev === now) yield* unchanged
          return noStore(200, { policy: policyValue(policy), policyRevision: now ?? null, restartRequired: false })
        }
      }
      // parseAccessRequest accepts only the actions above.
      return managementError(400, "validation_failed")
    })
  }

  // --- hugging face token -----------------------------------------------------------------

  /** /_localbase/hf-token: GET reads where the token comes from; POST saves, clears or checks it (models:manage). */
  readonly hfToken: Effect.Effect<Response, never, Request> = Effect.suspend(() => hfToken(this.opts))
}

/** json.Unmarshal into struct{ Action string }: the action, or "" when that fails. */
const headAction = (body: string): string => {
  try {
    const v: unknown = JSON.parse(body)
    if (typeof v !== "object" || v === null || Array.isArray(v)) return ""
    let action = ""
    // Go matches the field name exactly, else case-insensitively; the last member that matches wins.
    for (const [k, value] of Object.entries(v)) {
      if (k.toLowerCase() !== "action") continue
      if (value === null) continue
      if (typeof value !== "string") return ""
      action = value
    }
    return action
  } catch {
    return ""
  }
}

/**
 * prepareAccessChange names the provider on what needs one (DESIGN §13.6, item 5b), and refuses a
 * change that reaches past what the caller holds (item 5a).
 */
export const prepareAccessChange = (
  g: Guard,
  current: BrowserAccess | undefined,
  holds: ReadonlyArray<string>,
  identity: Identity | undefined,
  req: AccessRequest
): AccessError | undefined => {
  switch (req.action) {
    case "configure-cloudflare":
    case "upsert-oidc":
    case "upsert-github":
    case "upsert-magic-link":
      return g.checkSignInChange(holds, req.permissions ?? [])
    case "remove-registration":
    case "disable":
    case "configure-email-delivery":
    case "disable-email-delivery":
      return g.checkSignInChange(holds, [])
    case "invite-user": {
      const issuer = inviteIssuer(req.issuer, req.email, g.issuers, identity)
      if (issuer instanceof AccessError) return issuer
      req.issuer = issuer
      return g.checkGrantRoles(holds, req.roles ?? [])
    }
    case "replace-user-roles":
      return g.checkUser(holds, req.email) ?? g.checkGrantRoles(holds, req.roles ?? [])
    case "enable-user":
    case "disable-user":
    case "remove-user":
      return g.checkUser(holds, req.email)
    case "apply-policy": {
      // The issuers and their checks, as the command line's apply does them. With no provider at all
      // there is nothing to bind, and the answer, after the caller's own check below, is that one is
      // needed first (409 provider_not_configured, in the action).
      const policy = req.policy as Policy
      if (current !== undefined) {
        const refused = preparePolicy(policy, current, g.policy, identity)
        // preparePolicy names no missing provider here: current is set.
        if (refused instanceof AccessError) return refused
      }
      return g.checkPolicyChange(holds, policy)
    }
    case "clear-policy":
      return g.checkPolicyChange(holds, undefined)
  }
  return undefined
}
