// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The changes to browser access, as the admin API and `local-base access` both make them. The caller
 * holds the root's lease, passes the access settings it read under it, and records the change.
 */
import { Data, Effect, Result } from "effect"
import type { Store } from "../store/handle.ts"
import {
  type BrowserAccess,
  DEFAULT_BROWSER_PERMISSIONS,
  disableAccess,
  type Registration,
  saveAccess
} from "./access.ts"
import {
  checkMagicLink,
  type Planned,
  planCloudflare,
  planRegistration,
  planRemoveRegistration,
  RegistrationNotFoundError
} from "./accessPlans.ts"
import type { Identity } from "./decision.ts"
import { disableEmail, type EmailConfig, loadEmail, saveEmail } from "./email.ts"
import { checkDisableEmail, emailChanged, requireEmail } from "./emailPlans.ts"
import { inviteIssuer, issuersOf } from "./issuers.ts"
import { AccessError, type Policy, revision, starterPolicy } from "./policy.ts"
import { ProviderNotConfiguredError } from "./policyPlans.ts"
import { applyPolicy, loadPolicy } from "./policyStore.ts"
import { agedRoles } from "./roleAge.ts"
import { invitationSignIn } from "./userPlans.ts"
import { inviteUser, removeUser, replaceUserRoles, setUserStatus, type User } from "./users.ts"

/**
 * Judges what a change would leave (undefined: sign-in off) before it is written. The admin API
 * refuses a lockout here; the host is where one is repaired, so nothing stops it there.
 */
export type Approve<E> = (next: BrowserAccess | undefined) => Effect.Effect<void, E>
export const hostApproves: Approve<never> = () => Effect.void

/** The permissions given, else the current ones, else the defaults. */
const permissionsFor = (current: BrowserAccess | undefined, asked: ReadonlyArray<string> | undefined) =>
  asked ?? current?.permissions ?? DEFAULT_BROWSER_PERMISSIONS

const writePlanned = <E>(rootDir: string, planned: Planned, approve: Approve<E>) =>
  Effect.gen(function* () {
    yield* approve(planned.next)
    yield* saveAccess(rootDir, planned.next)
    return planned
  })

export interface CloudflareSignIn {
  readonly teamDomain: string
  readonly audience: string
  readonly origin: string
  readonly permissions: ReadonlyArray<string> | undefined
}

export const configureCloudflare = <E>(
  rootDir: string,
  current: BrowserAccess | undefined,
  asked: CloudflareSignIn,
  approve: Approve<E>
) =>
  Effect.gen(function* () {
    const permissions = permissionsFor(current, asked.permissions)
    const planned = planCloudflare(current, asked.teamDomain, asked.audience, asked.origin, permissions)
    return yield* writePlanned(rootDir, yield* Effect.fromResult(planned), approve)
  })

/** Adds or replaces a registration. A magic link also needs email delivery, and to be the only one. */
export const configureRegistration = <E>(
  rootDir: string,
  current: BrowserAccess | undefined,
  registration: Registration,
  origin: string,
  permissions: ReadonlyArray<string> | undefined,
  approve: Approve<E>
) =>
  Effect.gen(function* () {
    if (registration.kind === "magic-link") {
      const refused = checkMagicLink(current, yield* requireEmail(rootDir), registration.id)
      if (refused !== undefined) return yield* refused
    }
    const planned = planRegistration(current, registration, origin, permissionsFor(current, permissions))
    return yield* writePlanned(rootDir, yield* Effect.fromResult(planned), approve)
  })

/** Removes a registration and returns what is left: undefined when it was the last and sign-in is now off. */
export const removeSignInRegistration = <E>(
  rootDir: string,
  current: BrowserAccess | undefined,
  id: string,
  approve: Approve<E>,
  kind?: string
) =>
  Effect.gen(function* () {
    if (kind !== undefined && !current?.provider.registrations.some((r) => r.id === id && r.kind === kind)) {
      return yield* new RegistrationNotFoundError()
    }
    const { next } = yield* Effect.fromResult(planRemoveRegistration(current, id))
    yield* approve(next)
    yield* next === undefined ? disableAccess(rootDir) : saveAccess(rootDir, next)
    return next
  })

/** Saves the delivery settings and says whether they changed. A file that can't be read counts as changed. */
export const configureEmailDelivery = (rootDir: string, next: EmailConfig) =>
  Effect.gen(function* () {
    const previous = yield* Effect.result(loadEmail(rootDir))
    yield* saveEmail(rootDir, next)
    return Result.isFailure(previous) || emailChanged(previous.success, next)
  })

/** Says whether there was any to turn off. */
export const disableEmailDelivery = (rootDir: string, current: BrowserAccess | undefined) =>
  Effect.gen(function* () {
    const inUse = checkDisableEmail(current)
    if (inUse !== undefined) return yield* inUse
    return yield* disableEmail(rootDir)
  })

/** Stores a policy that preparePolicy accepted, and says whether it differs from the existing one. */
export const storePolicy = (store: Store, existing: Policy | undefined, policy: Policy) =>
  Effect.gen(function* () {
    yield* applyPolicy(store, policy)
    return existing === undefined || revision(existing) !== revision(policy)
  })

/** A policy is already stored, so it can't be started. */
export class PolicyExistsError extends Data.TaggedError("PolicyExistsError")<{ readonly message: string }> {}

/** Stores the first policy: email has every permission and nobody else has any. */
export const startPolicy = (store: Store, current: BrowserAccess | undefined, email: string, asked: string) =>
  Effect.gen(function* () {
    if (current === undefined) return yield* new ProviderNotConfiguredError()
    if ((yield* loadPolicy(store.sql)) !== undefined) {
      return yield* new PolicyExistsError({ message: "a browser access policy already exists" })
    }
    const issuer = inviteIssuer(asked, email, issuersOf(current), undefined)
    if (issuer instanceof AccessError) return yield* issuer
    const policy = starterPolicy(email, issuer)
    yield* applyPolicy(store, policy)
    return policy
  })

/**
 * Adds permissions to a role: these, or without any the ones newer than it. Only the host may: it takes no
 * caller, and gives what nobody signed in may hold. Returns the role's id and what it didn't have yet.
 */
export const grantToRole = (store: Store, name: string, asked: ReadonlyArray<string> | undefined) =>
  Effect.gen(function* () {
    const policy = yield* loadPolicy(store.sql)
    const aged = (yield* agedRoles(store.sql)).find((r) => r.name === name)
    const role = policy?.roles.find((r) => r.name === name)
    if (policy === undefined)
      return yield* new AccessError({
        code: "policy-not-configured",
        message: "Configure a browser access policy first."
      })
    if (role === undefined || aged === undefined)
      return yield* new AccessError({ code: "role-not-found", message: `Unknown browser access role: ${name}.` })
    const added = (asked ?? aged.newer).filter((p) => !role.permissions.includes(p))
    if (added.length > 0) {
      role.permissions = [...role.permissions, ...added]
      yield* applyPolicy(store, policy)
    }
    return { id: aged.id, added }
  })

export interface Invitation {
  readonly email: string
  readonly roles: ReadonlyArray<string>
  /** The provider the person will use; "" to choose it when there is only one. */
  readonly issuer: string
  readonly sendEmail: boolean
}

/**
 * Records a person who may sign in. Delivery is resolved before anything is written, and returned for
 * sendInvitation when an email was asked for.
 */
export const invitePerson = (
  store: Store,
  rootDir: string,
  current: BrowserAccess | undefined,
  asked: Invitation,
  inviter: Identity | undefined
) =>
  Effect.gen(function* () {
    if (current === undefined) return yield* new ProviderNotConfiguredError()
    const delivery = asked.sendEmail ? yield* requireEmail(rootDir) : undefined
    const issuer = inviteIssuer(asked.issuer, asked.email, issuersOf(current), inviter)
    if (issuer instanceof AccessError) return yield* issuer
    const user = yield* inviteUser(store, asked.email, asked.roles, issuer)
    return { user, signInUrl: invitationSignIn(current), delivery }
  })

export type UserAction = "replace-user-roles" | "enable-user" | "disable-user" | "remove-user"

/** Changes one person's record, and says whether anything changed. */
export const changePerson = (store: Store, action: UserAction, email: string, roles: ReadonlyArray<string> = []) => {
  switch (action) {
    case "replace-user-roles":
      return replaceUserRoles(store, email, roles)
    case "enable-user":
      return setUserStatus(store, email, "active")
    case "disable-user":
      return setUserStatus(store, email, "disabled")
    case "remove-user":
      // A removed person isn't found, so this always changes something.
      return Effect.map(removeUser(store, email), (user: User) => ({ user, changed: true }))
  }
}
