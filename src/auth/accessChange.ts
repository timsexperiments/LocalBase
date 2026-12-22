// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Browser access: reading its state, testing it and changing it. A change is refused when it reaches
 * past what the caller holds, or would lock the caller or everyone out of access management.
 */
import { Effect, Result } from "effect"
import { acquireOperation } from "../lease/lease.ts"
import { invalid, orUnavailable, refused, Unavailable } from "../shared/refusal.ts"
import { unchanged } from "../shared/unchanged.ts"
import {
  type BrowserAccess,
  accessSummary,
  disableAccess,
  loadAccess,
  type Provider,
  type Registration,
  saveAccess
} from "./access.ts"
import { planCloudflare, planRegistration, planRemoveRegistration } from "./accessPlans.ts"
import type { Principal } from "./auth.ts"
import type { Identity } from "./decision.ts"
import { disableEmail, type EmailConfig, emailSummary, loadEmail, saveEmail } from "./email.ts"
import { checkDisableEmail, emailChanged, requireEmail, sendTestEmail } from "./emailPlans.ts"
import { ERR_SELF_RECORD, type Guard, loadGuard } from "./guard.ts"
import { countUnbound, inviteIssuer, issuersOf, openSignIn, unboundTotal } from "./issuers.ts"
import { type AdminContext, asRefusal, currentCaller, done, refusedBy } from "./operation.ts"
import { AccessError, clonePolicy, normalizePolicy, type Policy, policyJSON, revision } from "./policy.ts"
import { preparePolicy, ProviderNotConfiguredError, testPolicy } from "./policyPlans.ts"
import { applyPolicy, clearPolicy, loadPolicy } from "./policyStore.ts"
import { invitationSignIn, sendInvitation } from "./userPlans.ts"
import {
  inviteUser,
  listUsers,
  removeUser,
  replaceUserRoles,
  setUserStatus,
  signedIn,
  type User,
  userValue
} from "./users.ts"

/** An access management request. */
export interface AccessRequest {
  action: string
  provider: Provider | undefined
  registration: Registration | undefined
  origin: string
  /** undefined: absent or null. */
  permissions: Array<string> | undefined
  registrationId: string
  config: EmailConfig | undefined
  to: string
  email: string
  /** undefined: absent or null. */
  roles: Array<string> | undefined
  sendEmail: boolean
  issuer: string
  policy: Policy | undefined
  expectedRevision: string | undefined
  identity: Identity | undefined
}

const SERVICE = "Access management"
const unavailable = () => new Unavailable({ service: SERVICE })

const policyValue = (p: Policy): unknown => JSON.parse(policyJSON(p))

/** The access settings, policy, people and who has signed in. */
export const readAccess = Effect.fn("admin.readAccess")(function* (ctx: AdminContext) {
  const { store, rootDir } = ctx
  const { cfg, policy, users, email, who } = yield* Effect.all({
    cfg: loadAccess(rootDir),
    policy: loadPolicy(store.sql),
    users: listUsers(store),
    email: loadEmail(rootDir),
    who: signedIn(store)
  }).pipe(orUnavailable(SERVICE))
  let unbound = 0
  if (issuersOf(cfg).length > 0) unbound = unboundTotal(yield* countUnbound(store.sql).pipe(orUnavailable(SERVICE)))
  const open = openSignIn(cfg, policy)
  const signedInNow = who.map((s) => ({
    ...(s.email !== "" ? { email: s.email } : {}),
    issuer: s.issuer,
    lastSeen: s.lastSeen
  }))
  const out = {
    config: cfg === undefined ? null : accessSummary(cfg),
    emailDelivery: email === undefined ? null : emailSummary(email),
    ...(open !== "" ? { openSignIn: open } : {}),
    policy: policy === undefined ? null : policyValue(policy),
    policyRevision: revision(policy) ?? null,
    roles: policy === undefined ? [] : policy.roles,
    ...(who.length > 0 ? { signedIn: signedInNow } : {}),
    ...(unbound > 0 ? { unboundBindings: unbound } : {}),
    users: users.map(userValue)
  }
  return done(out)
})

/**
 * Names the provider on what needs one, and refuses a change that reaches past what the caller holds.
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
      // With no provider there is nothing to bind: after the caller's own check below, the answer is
      // that one is needed first.
      const policy = req.policy as Policy
      if (current !== undefined) {
        const invalidPolicy = preparePolicy(policy, current, g.policy, identity)
        if (invalidPolicy instanceof AccessError) return invalidPolicy
      }
      return g.checkPolicyChange(holds, policy)
    }
    case "clear-policy":
      return g.checkPolicyChange(holds, undefined)
  }
  return undefined
}

/** One change being made: who asked, and the access settings as they were. */
interface Change {
  readonly ctx: AdminContext
  readonly p: Principal
  readonly req: AccessRequest
  readonly current: BrowserAccess | undefined
}

/** Refuses a change that would lock the caller or everyone out of access management. */
const checkLockout = (change: Change, email: string, selfRecord: boolean, apply: (next: Guard) => void) =>
  Effect.gen(function* () {
    const { ctx, p } = change
    const guard = yield* loadGuard(ctx.store, change.current).pipe(orUnavailable(SERVICE))
    const caller = p.kind === "browser-session" ? p.identity : undefined
    if (selfRecord && guard.isCaller(caller, email)) return yield* refusedBy(ERR_SELF_RECORD)
    const lockedOut = guard.checkChange(caller, apply)
    if (lockedOut !== undefined) return yield* refusedBy(lockedOut)
    yield* ctx.beforeWrite
  })

/** checkLockout for a change of who can sign in: next is the configuration it leaves, undefined for none. */
const checkSignInLockout = (change: Change, next: BrowserAccess | undefined) =>
  checkLockout(change, "", false, (guard) => {
    guard.providerPerms = next?.permissions ?? []
    guard.issuers = issuersOf(next)
  })

/** Email delivery for an action that needs it. */
const needEmail = (rootDir: string) =>
  requireEmail(rootDir).pipe(
    Effect.mapError((e) =>
      e._tag === "EmailLoadError"
        ? refused(409, "email_delivery_unreadable", e.message)
        : refused(409, "email_delivery_not_configured")
    )
  )

/** Saves a planned sign-in change unless it locks anyone out. */
const saveSignIn = (change: Change, next: BrowserAccess, changed: boolean, body: unknown) =>
  Effect.gen(function* () {
    yield* checkSignInLockout(change, next)
    yield* saveAccess(change.ctx.rootDir, next).pipe(Effect.mapError(() => invalid()))
    if (!changed) yield* unchanged
    return done(body)
  })

const configured = (next: BrowserAccess) => ({ config: accessSummary(next), restartRequired: true })

const configureProvider = (change: Change) =>
  Effect.gen(function* () {
    const { req, current, ctx } = change
    if (req.action === "configure-cloudflare") {
      const plan = planCloudflare(
        current,
        req.provider?.teamDomain ?? "",
        req.provider?.audience ?? "",
        req.origin,
        req.permissions ?? []
      )
      if (plan._tag === "Failure") return yield* invalid()
      return yield* saveSignIn(change, plan.success.next, plan.success.changed, configured(plan.success.next))
    }
    if (req.action === "upsert-magic-link") yield* needEmail(ctx.rootDir)
    if (req.registration === undefined) return yield* invalid()
    const plan = planRegistration(current, req.registration, req.origin, req.permissions ?? [])
    // The merged configuration is invalid (too many registrations, say).
    if (plan._tag === "Failure") return yield* invalid()
    return yield* saveSignIn(change, plan.success.next, plan.success.changed, configured(plan.success.next))
  })

const removeRegistration = (change: Change) =>
  Effect.gen(function* () {
    const { req, current, ctx } = change
    const plan = planRemoveRegistration(current, req.registrationId)
    if (plan._tag === "Failure") return yield* refused(404, "registration_not_found")
    const { next, disable } = plan.success
    const removed = { removedRegistrationId: req.registrationId, restartRequired: true }
    if (disable || next === undefined) {
      // The last one: turn access off rather than save an empty provider.
      yield* checkSignInLockout(change, undefined)
      yield* disableAccess(ctx.rootDir).pipe(orUnavailable(SERVICE))
      return done({ config: null, ...removed })
    }
    return yield* saveSignIn(change, next, true, { config: accessSummary(next), ...removed })
  })

const disableSignIn = (change: Change) =>
  Effect.gen(function* () {
    yield* checkSignInLockout(change, undefined)
    const disabled = yield* disableAccess(change.ctx.rootDir).pipe(orUnavailable(SERVICE))
    if (!disabled) yield* unchanged
    return done({ disabled, restartRequired: disabled })
  })

const configureEmail = ({ ctx, req }: Change) =>
  Effect.gen(function* () {
    const config = req.config as EmailConfig
    // A configuration that can't be read counts as changed: the save replaces it.
    const previous = yield* Effect.result(loadEmail(ctx.rootDir))
    yield* saveEmail(ctx.rootDir, config).pipe(Effect.mapError(() => invalid()))
    if (Result.isSuccess(previous) && !emailChanged(previous.success, config)) yield* unchanged
    return done({ emailDelivery: emailSummary(config), restartRequired: false })
  })

const removeEmail = ({ ctx, current }: Change) =>
  Effect.gen(function* () {
    // A magic link needs it.
    if (checkDisableEmail(current) !== undefined) return yield* refused(409, "email_delivery_in_use")
    const disabled = yield* disableEmail(ctx.rootDir).pipe(orUnavailable(SERVICE))
    if (!disabled) yield* unchanged
    return done({ emailDeliveryDisabled: disabled, restartRequired: false })
  })

const invite = ({ ctx, req, current }: Change) =>
  Effect.gen(function* () {
    if (current === undefined) return yield* refused(409, "provider_not_configured")
    const email = req.sendEmail ? yield* needEmail(ctx.rootDir) : undefined
    const user = yield* inviteUser(ctx.store, req.email, req.roles ?? [], req.issuer).pipe(Effect.mapError(asRefusal))
    const signInUrl = invitationSignIn(current)
    const emailDelivered =
      email !== undefined && Result.isSuccess(yield* Effect.result(sendInvitation(email, user.email, signInUrl)))
    return done({ emailDelivered, signInUrl, user: userValue(user) }, 201)
  })

/** The change to one person's record, as the lockout check applies it to a copy. */
const applyToUser = (req: AccessRequest) => (next: Guard) => {
  const u = next.user(req.email)
  if (u === undefined) return
  if (req.action === "replace-user-roles") u.roles = [...(req.roles ?? [])]
  else if (req.action === "disable-user") u.status = "disabled"
  else {
    // The record stays, and a sign-in stays refused for it until they are invited again.
    u.status = "removed"
    u.roles = []
  }
}

const userWrite = ({ ctx, req }: Change) => {
  const store = ctx.store
  switch (req.action) {
    case "replace-user-roles":
      return replaceUserRoles(store, req.email, req.roles ?? [])
    case "enable-user":
      return setUserStatus(store, req.email, "active")
    case "disable-user":
      return setUserStatus(store, req.email, "disabled")
    default:
      // Removing always changes something: a removed person isn't found.
      return Effect.map(removeUser(store, req.email), (user: User) => ({ user, changed: true }))
  }
}

const changeUser = (change: Change) =>
  Effect.gen(function* () {
    const { req } = change
    if (req.action !== "enable-user") {
      yield* checkLockout(change, req.email, req.action !== "replace-user-roles", applyToUser(req))
    }
    const { user, changed } = yield* userWrite(change).pipe(Effect.mapError(asRefusal))
    if (!changed) yield* unchanged
    return done({ user: userValue(user) })
  })

const changePolicy = (change: Change) =>
  Effect.gen(function* () {
    const { ctx, req, current } = change
    const clearing = req.action === "clear-policy"
    if (!clearing && current === undefined) return yield* refused(409, "provider_not_configured")
    const existing = yield* loadPolicy(ctx.store.sql).pipe(orUnavailable(SERVICE))
    const before = revision(existing)
    if (before !== req.expectedRevision) return yield* refused(409, "policy_revision_conflict")
    yield* checkLockout(change, "", false, (next) => {
      if (clearing) {
        // Managed users block clearing; clearPolicy gives that refusal.
        if (next.managed() === 0) next.policy = undefined
        return
      }
      // Judge the policy as it will be stored; applyPolicy rejects an invalid one.
      if (req.policy === undefined) return
      const candidate = clonePolicy(req.policy)
      if (normalizePolicy(candidate) === undefined) next.policy = candidate
    })
    if (clearing) {
      const cleared = yield* clearPolicy(ctx.store).pipe(
        Effect.mapError((e) => (e instanceof AccessError ? refusedBy(e) : unavailable()))
      )
      if (!cleared) yield* unchanged
      return done({ cleared, policyRevision: null, restartRequired: false })
    }
    const policy = req.policy as Policy
    yield* applyPolicy(ctx.store, policy).pipe(Effect.mapError(asRefusal))
    const after = revision(policy)
    // The revision is the policy's content, in any order.
    if (before !== undefined && before === after) yield* unchanged
    return done({ policy: policyValue(policy), policyRevision: after ?? null, restartRequired: false })
  })

const dispatch = (change: Change) => {
  switch (change.req.action) {
    case "configure-cloudflare":
    case "upsert-oidc":
    case "upsert-magic-link":
      return configureProvider(change)
    case "remove-registration":
      return removeRegistration(change)
    case "disable":
      return disableSignIn(change)
    case "configure-email-delivery":
      return configureEmail(change)
    case "disable-email-delivery":
      return removeEmail(change)
    case "invite-user":
      return invite(change)
    case "replace-user-roles":
    case "enable-user":
    case "disable-user":
    case "remove-user":
      return changeUser(change)
    case "apply-policy":
    case "clear-policy":
      return changePolicy(change)
    default:
      return Effect.fail(invalid())
  }
}

/** What a policy would give an identity, without changing anything. */
export const testAccessPolicy = Effect.fn("admin.testAccessPolicy")(function* (ctx: AdminContext, identity: Identity) {
  const current = yield* loadAccess(ctx.rootDir).pipe(orUnavailable(SERVICE))
  const { decision, policyConfigured } = yield* testPolicy(ctx.store, current, identity).pipe(
    Effect.mapError((e) =>
      e instanceof ProviderNotConfiguredError ? refused(409, "provider_not_configured") : unavailable()
    )
  )
  return done({ matchedRoles: decision.matchedRoles, permissions: decision.permissions, policyConfigured })
})

export const testEmailDelivery = Effect.fn("admin.testEmailDelivery")(function* (ctx: AdminContext, to: string) {
  const email = yield* needEmail(ctx.rootDir)
  yield* sendTestEmail(email, to).pipe(Effect.mapError(() => refused(502, "email_delivery_failed")))
  return done({ emailDelivered: true, to })
})

/** Makes one change for p, under the root's lease and the admin lock. */
export const changeAccess = Effect.fn("admin.changeAccess")(function* (
  ctx: AdminContext,
  p: Principal,
  req: AccessRequest
) {
  const name = req.action === "invite-user" ? "invite browser user" : "update browser access"
  const locked = ctx.lock.withPermits(1)(
    Effect.gen(function* () {
      const current = yield* loadAccess(ctx.rootDir).pipe(orUnavailable(SERVICE))
      const caller = yield* currentCaller(ctx, p, SERVICE)
      if (!caller.holds.includes("access:manage")) return yield* refused(403, "insufficient_permissions")
      const guard = yield* loadGuard(ctx.store, current).pipe(orUnavailable(SERVICE))
      const past = prepareAccessChange(guard, current, caller.holds, p.identity, req)
      if (past !== undefined) return yield* refusedBy(past)
      return yield* dispatch({ ctx, p, req, current })
    })
  )
  return yield* Effect.acquireUseRelease(
    acquireOperation(ctx.rootDir, name).pipe(orUnavailable(SERVICE)),
    () => locked,
    (lease) => lease.release
  )
})
