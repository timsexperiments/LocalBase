// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Browser access: reading its state, testing it and changing it. A change is refused when it reaches
 * past what the caller holds, or would lock the caller or everyone out of access management.
 */
import { Effect, Schema, type Types } from "effect"
import { acquireOperation } from "../lease/lease.ts"
import { invalid, orUnavailable, Refused, refused, Unavailable } from "../shared/refusal.ts"
import { unchanged } from "../shared/unchanged.ts"
import {
  AccessLoadError,
  accessSummary,
  type BrowserAccess,
  disableAccess,
  loadAccess,
  ProviderSchema,
  RegistrationSchema
} from "./access.ts"
import { EmailNotConfiguredError, type Planned, RegistrationNotFoundError } from "./accessPlans.ts"
import {
  changePerson,
  configureCloudflare,
  configureEmailDelivery,
  configureRegistration,
  disableEmailDelivery,
  invitePerson,
  removeSignInRegistration,
  storePolicy,
  type UserAction
} from "./accessWrites.ts"
import { keysLeftBy } from "./apiKeys.ts"
import type { Principal } from "./auth.ts"
import type { Identity } from "./decision.ts"
import { type EmailConfig, emailSummary, loadEmail, EmailSchema } from "./email.ts"
import { EmailInUseError, EmailLoadError, requireEmail, sendTestEmail } from "./emailPlans.ts"
import { ERR_SELF_RECORD, type Guard, loadGuard } from "./guard.ts"
import { countUnbound, inviteIssuer, issuersOf, openSignIn, unboundTotal } from "./issuers.ts"
import { publicKey } from "./keys.ts"
import { type AdminContext, asRefusal, currentCaller, done, refusedBy } from "./operation.ts"
import { AccessError, clonePolicy, normalizePolicy, type Policy, policyJSON, revision, PolicySchema } from "./policy.ts"
import { preparePolicy, ProviderNotConfiguredError, testPolicy } from "./policyPlans.ts"
import { clearPolicy, loadPolicy } from "./policyStore.ts"
import { agedRoles } from "./roleAge.ts"
import { sendInvitation } from "./userPlans.ts"
import { listUsers, signedIn, signedInAs, signOutPerson, userValue } from "./users.ts"
import { text, maybe, flag } from "../shared/schema.ts"

/** An access management request. */
export const AccessRequestSchema = Schema.Struct({
  action: text,
  provider: maybe(ProviderSchema),
  registration: maybe(RegistrationSchema),
  origin: text,
  permissions: maybe(Schema.mutable(Schema.Array(Schema.String))),
  registrationId: text,
  config: maybe(EmailSchema),
  to: text,
  email: text,
  roles: maybe(Schema.mutable(Schema.Array(Schema.String))),
  sendEmail: flag,
  issuer: text,
  policy: maybe(PolicySchema),
  expectedPolicyRevision: maybe(Schema.String),
  identity: maybe(Schema.Struct({ issuer: text, subject: text, verifiedEmail: text }))
})
export type AccessRequest = Types.Mutable<typeof AccessRequestSchema.Type>

const SERVICE = "Access management"
const unavailable = () => new Unavailable({ service: SERVICE })

const policyValue = (p: Policy): unknown => JSON.parse(policyJSON(p))

/** The access settings, policy, people and who has signed in. */
export const readAccess = Effect.fnUntraced(function* (ctx: AdminContext) {
  const { store, rootDir } = ctx
  const { cfg, policy, aged, users, email, who } = yield* Effect.all({
    cfg: loadAccess(rootDir),
    policy: loadPolicy(store.sql),
    aged: agedRoles(store.sql),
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
  const newer = new Map(aged.map((r) => [r.name, r.newer]))
  const out = {
    config: cfg === undefined ? null : accessSummary(cfg),
    emailDelivery: email === undefined ? null : emailSummary(email),
    ...(open !== "" ? { openSignIn: open } : {}),
    policy: policy === undefined ? null : policyValue(policy),
    policyRevision: revision(policy) ?? null,
    roles: (policy?.roles ?? []).map((r) => {
      const lacks = newer.get(r.name) ?? []
      return lacks.length > 0 ? { ...r, newerPermissions: lacks } : r
    }),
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
      return g.checkRestore(holds, req.email) ?? g.checkGrantRoles(holds, req.roles ?? [])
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
  /** The permissions p has now. */
  readonly holds: ReadonlyArray<string>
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

/** What the admin API answers when a change can't be made. */
const accessRefusal = (err: unknown): Refused | Unavailable => {
  if (err instanceof Refused || err instanceof Unavailable) return err
  if (err instanceof EmailLoadError) return refused(409, "email_delivery_unreadable", err.message)
  if (err instanceof EmailNotConfiguredError) return refused(409, "email_delivery_not_configured")
  if (err instanceof EmailInUseError) return refused(409, "email_delivery_in_use")
  if (err instanceof RegistrationNotFoundError) return refused(404, "registration_not_found")
  if (err instanceof ProviderNotConfiguredError) return refused(409, "provider_not_configured")
  if (err instanceof AccessLoadError) return unavailable()
  return asRefusal(err)
}

const configured = ({ next, changed }: Planned) =>
  Effect.gen(function* () {
    if (!changed) yield* unchanged
    return done({ config: accessSummary(next), restartRequired: true })
  })

const configureProvider = (change: Change) => {
  const { req, current, ctx } = change
  const approve = (next: BrowserAccess | undefined) => checkSignInLockout(change, next)
  const { origin, permissions = [] } = req
  if (req.provider !== undefined) {
    const { teamDomain, audience } = req.provider
    const asked = { teamDomain, audience, origin, permissions }
    return Effect.flatMap(configureCloudflare(ctx.rootDir, current, asked, approve), configured)
  }
  if (req.registration === undefined) return Effect.fail(invalid())
  return Effect.flatMap(
    configureRegistration(ctx.rootDir, current, req.registration, origin, permissions, approve),
    configured
  )
}

const removeRegistration = (change: Change) =>
  Effect.gen(function* () {
    const { req, current, ctx } = change
    const approve = (next: BrowserAccess | undefined) => checkSignInLockout(change, next)
    const left = yield* removeSignInRegistration(ctx.rootDir, current, req.registrationId, approve)
    return done({
      config: left === undefined ? null : accessSummary(left),
      removedRegistrationId: req.registrationId,
      restartRequired: true
    })
  })

const disableSignIn = (change: Change) =>
  Effect.gen(function* () {
    yield* checkSignInLockout(change, undefined)
    const disabled = yield* disableAccess(change.ctx.rootDir)
    if (!disabled) yield* unchanged
    return done({ disabled, restartRequired: disabled })
  })

const configureEmail = ({ ctx, req }: Change) =>
  Effect.gen(function* () {
    const config = req.config as EmailConfig
    if (!(yield* configureEmailDelivery(ctx.rootDir, config))) yield* unchanged
    return done({ emailDelivery: emailSummary(config), restartRequired: false })
  })

const removeEmail = ({ ctx, current }: Change) =>
  Effect.gen(function* () {
    const disabled = yield* disableEmailDelivery(ctx.rootDir, current)
    if (!disabled) yield* unchanged
    return done({ emailDeliveryDisabled: disabled, restartRequired: false })
  })

const invite = ({ ctx, p, req, current }: Change) =>
  Effect.gen(function* () {
    const { email, roles = [], issuer, sendEmail } = req
    const invited = yield* invitePerson(
      ctx.store,
      ctx.rootDir,
      current,
      { email, roles, issuer, sendEmail },
      p.identity
    )
    const emailDelivered = yield* sendInvitation(invited)
    return done({ emailDelivered, signInUrl: invited.signInUrl, user: userValue(invited.user) }, 201)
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

const changeUser = (change: Change, action: UserAction) =>
  Effect.gen(function* () {
    const { req, ctx, holds } = change
    if (action !== "enable-user") {
      yield* checkLockout(change, req.email, action !== "replace-user-roles", applyToUser(req))
    }
    const { user, changed } = yield* changePerson(ctx.store, action, req.email, req.roles)
    if (!changed) yield* unchanged
    if (action !== "remove-user") return done({ user: userValue(user) })
    const { keys, unknown } = yield* keysLeftBy(ctx.store.sql, user).pipe(orUnavailable(SERVICE))
    const listed = holds.includes("keys:read") ? { keys: keys.map((k) => publicKey(k)) } : {}
    return done({ keysLeft: { count: keys.length, ...listed, unknownMaker: unknown }, user: userValue(user) })
  })

const signOutUser = ({ ctx, req, holds, current }: Change) =>
  Effect.gen(function* () {
    const guard = yield* loadGuard(ctx.store, current).pipe(orUnavailable(SERVICE))
    const accounts = yield* signedInAs(ctx.store, req.email)
    const past = guard.checkSignOut(holds, req.email, accounts)
    if (past !== undefined) return yield* refusedBy(past)
    const { ended, user } = yield* signOutPerson(ctx.store, req.email)
    if (ended === 0) yield* unchanged
    return done({ sessionsEnded: ended, ...(user === undefined ? {} : { user: userValue(user) }) })
  })

const changePolicy = (change: Change) =>
  Effect.gen(function* () {
    const { ctx, req, current } = change
    const clearing = req.action === "clear-policy"
    if (!clearing && current === undefined) return yield* new ProviderNotConfiguredError()
    const existing = yield* loadPolicy(ctx.store.sql).pipe(orUnavailable(SERVICE))
    if (revision(existing) !== req.expectedPolicyRevision) return yield* refused(409, "policy_revision_conflict")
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
        Effect.mapError((e) => (e instanceof AccessError ? e : unavailable()))
      )
      if (!cleared) yield* unchanged
      return done({ cleared, policyRevision: null, restartRequired: false })
    }
    const policy = req.policy as Policy
    if (!(yield* storePolicy(ctx.store, existing, policy))) yield* unchanged
    return done({ policy: policyValue(policy), policyRevision: revision(policy) ?? null, restartRequired: false })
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
      return changeUser(change, change.req.action)
    case "sign-out-user":
      return signOutUser(change)
    case "apply-policy":
    case "clear-policy":
      return changePolicy(change)
    default:
      return Effect.fail(invalid())
  }
}

/** What a policy would give an identity, without changing anything. */
export const testAccessPolicy = Effect.fnUntraced(function* (ctx: AdminContext, identity: Identity) {
  const current = yield* loadAccess(ctx.rootDir).pipe(orUnavailable(SERVICE))
  const { decision, policyConfigured } = yield* testPolicy(ctx.store, current, identity).pipe(
    Effect.mapError((e) => (e instanceof ProviderNotConfiguredError ? accessRefusal(e) : unavailable()))
  )
  return done({ matchedRoles: decision.matchedRoles, permissions: decision.permissions, policyConfigured })
})

export const testEmailDelivery = Effect.fnUntraced(function* (ctx: AdminContext, to: string) {
  const email = yield* requireEmail(ctx.rootDir).pipe(Effect.mapError(accessRefusal))
  yield* sendTestEmail(email, to).pipe(Effect.mapError(() => refused(502, "email_delivery_failed")))
  return done({ emailDelivered: true, to })
})

/** Makes one change for p, under the root's lease and the admin lock. */
export const changeAccess = Effect.fnUntraced(function* (ctx: AdminContext, p: Principal, req: AccessRequest) {
  const name = req.action === "invite-user" ? "invite browser user" : "update browser access"
  const locked = ctx.lock.withPermits(1)(
    Effect.gen(function* () {
      const current = yield* loadAccess(ctx.rootDir).pipe(orUnavailable(SERVICE))
      const caller = yield* currentCaller(ctx, p, SERVICE)
      if (!caller.holds.includes("access:manage")) return yield* refused(403, "insufficient_permissions")
      const guard = yield* loadGuard(ctx.store, current).pipe(orUnavailable(SERVICE))
      const past = prepareAccessChange(guard, current, caller.holds, p.identity, req)
      if (past !== undefined) return yield* refusedBy(past)
      return yield* dispatch({ ctx, p, holds: caller.holds, req, current }).pipe(Effect.mapError(accessRefusal))
    })
  )
  return yield* Effect.acquireUseRelease(
    acquireOperation(ctx.rootDir, name).pipe(orUnavailable(SERVICE)),
    () => locked,
    (lease) => lease.release
  )
})
