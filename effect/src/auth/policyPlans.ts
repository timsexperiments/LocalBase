// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The policy rules both callers apply (internal/auth/policy_plans.go): the check before an apply, and
 * the policy test. Applying, clearing, adopting an issuer and the starter policy live elsewhere in
 * this package.
 */
import { Data, Effect } from "effect"
import type { BrowserAccess } from "./access.ts"
import { type Decision, type Identity, resolvePolicy } from "./decision.ts"
import { Guard } from "./guard.ts"
import { bindIssuers, issuersOf } from "./issuers.ts"
import type { AccessError, Policy } from "./policy.ts"
import { loadPolicy } from "./policyStore.ts"
import type { Db } from "./sqlscan.ts"

/** A policy is about who signs in, so applying or testing one needs a sign-in provider. */
export class ProviderNotConfiguredError extends Data.TaggedError("ProviderNotConfiguredError")<{
  readonly message: string
}> {
  constructor() {
    super({ message: "no browser identity provider is configured" })
  }
}

/**
 * What both callers do to a policy between parsing it and applying it. p must already be normalized.
 * cfg is the browser access configuration, existing the stored policy (undefined for none), and caller
 * the person applying it, or undefined from the command line.
 *
 * It names the provider on each email and domain binding that has none (the caller's own, or the only
 * one), then refuses a new binding on a provider that isn't configured (one the stored policy already
 * has may stay).
 */
export const preparePolicy = (
  p: Policy,
  cfg: BrowserAccess | undefined,
  existing: Policy | undefined,
  caller: Identity | undefined
): ProviderNotConfiguredError | AccessError | undefined => {
  if (cfg === undefined) return new ProviderNotConfiguredError()
  const issuers = issuersOf(cfg)
  const unnamed = bindIssuers(p, issuers, caller)
  if (unnamed !== undefined) return unnamed
  if (issuers.length === 0) return undefined // with no provider to name, there is nothing to check a name against
  return new Guard(existing, [], [], issuers).checkBindingIssuers(p)
}

/**
 * What the policy would give id: the roles it matches and the permissions they grant, or, with no
 * policy, the provider-wide permissions. policyConfigured says whether a policy is stored. It changes
 * nothing (resolvePolicy without claiming).
 */
export const testPolicy = Effect.fn("auth.testPolicy")(function* (
  db: Db,
  cfg: BrowserAccess | undefined,
  id: Identity
) {
  if (cfg === undefined) return yield* new ProviderNotConfiguredError()
  const d: Decision = (yield* resolvePolicy(db, id, false)) ?? { matchedRoles: [], permissions: cfg.permissions }
  const policy = yield* loadPolicy(db.sql)
  return { decision: d, policyConfigured: policy !== undefined }
})
