// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The plan cores for browser access (internal/auth/access_plans.go): each takes the current
 * configuration (undefined when browser access is off) and the change, and returns the configuration
 * it would leave, validated. None reads or writes a file, so a caller runs its own checks on the
 * result (the gateway's lockout) before it writes it with saveAccess, or removes the file with
 * disableAccess. Permissions arrive decided: a caller that defaults them does so before the plan.
 */
import { Data, Result } from "effect"
import {
  accessJSON,
  type BrowserAccess,
  type Registration,
  removeRegistration,
  upsertRegistration,
  validateAccess
} from "./access.ts"
import { canonical } from "./auth.ts"
import type { EmailConfig } from "./email.ts"

/** A configuration a plan refused: message says why, in the words validateAccess uses. */
export class ValidationError extends Data.TaggedError("ValidationError")<{ readonly message: string }> {}

/** No direct registration has the id. */
export class RegistrationNotFoundError extends Data.TaggedError("RegistrationNotFoundError")<{
  readonly message: string
}> {
  constructor() {
    super({ message: "registration not found" })
  }
}

/** Magic-link sign-in needs email delivery configured first. */
export class EmailNotConfiguredError extends Data.TaggedError("EmailNotConfiguredError")<{ readonly message: string }> {
  constructor() {
    super({ message: "email delivery is not configured" })
  }
}

/** Another magic-link registration, id, is configured. Only one may be. */
export class MagicLinkExistsError extends Data.TaggedError("MagicLinkExistsError")<{
  readonly id: string
  readonly message: string
}> {
  constructor(id: string) {
    super({ id, message: `magic-link registration ${id} is configured` })
  }
}

const savedForm = (a: BrowserAccess): string =>
  accessJSON({
    ...a,
    permissions: canonical(a.permissions),
    provider: {
      ...a.provider,
      registrations: [...a.provider.registrations].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
    }
  })

/**
 * Whether next differs from current in what a save would keep; either may be undefined, for browser
 * access off. Both are compared in the form the plans write: permissions canonical and registrations
 * in id order. Everything else is compared exactly, case included.
 */
export const accessChanged = (current: BrowserAccess | undefined, next: BrowserAccess | undefined): boolean => {
  if (current === undefined || next === undefined) return current !== next
  return savedForm(current) !== savedForm(next)
}

export interface Planned {
  readonly next: BrowserAccess
  readonly changed: boolean
}

/** Plans Cloudflare Access sign-in, replacing whatever is configured. */
export const planCloudflare = (
  current: BrowserAccess | undefined,
  teamDomain: string,
  audience: string,
  origin: string,
  permissions: ReadonlyArray<string>
): Result.Result<Planned, ValidationError> => {
  const next: BrowserAccess = {
    provider: { kind: "cloudflare-access", teamDomain, audience, registrations: [] },
    origin,
    permissions: [...permissions]
  }
  const invalid = validateAccess(next)
  if (invalid !== undefined) return Result.fail(new ValidationError({ message: invalid }))
  next.permissions = canonical(permissions)
  return Result.succeed({ next, changed: accessChanged(current, next) })
}

/**
 * Plans adding reg as a direct registration, or replacing the one with its id. A Cloudflare provider is
 * replaced. A magic-link registration is checked with checkMagicLink first.
 */
export const planRegistration = (
  current: BrowserAccess | undefined,
  reg: Registration,
  origin: string,
  permissions: ReadonlyArray<string>
): Result.Result<Planned, ValidationError> => {
  const next = upsertRegistration(current, reg, origin, permissions)
  const invalid = validateAccess(next)
  if (invalid !== undefined) return Result.fail(new ValidationError({ message: invalid }))
  return Result.succeed({ next, changed: accessChanged(current, next) })
}

/**
 * Checks that a magic-link registration with the id may be added: email delivery must be configured
 * (email is undefined when it isn't) and no other magic-link registration may be.
 */
export const checkMagicLink = (
  current: BrowserAccess | undefined,
  email: EmailConfig | undefined,
  id: string
): EmailNotConfiguredError | MagicLinkExistsError | undefined => {
  if (email === undefined) return new EmailNotConfiguredError()
  if (current !== undefined && current.provider.kind === "direct") {
    for (const r of current.provider.registrations) {
      if (r.kind === "magic-link" && r.id !== id) return new MagicLinkExistsError(r.id)
    }
  }
  return undefined
}

/**
 * Plans removing the direct registration with the id. When it was the last one, disable is true and
 * next undefined: the caller turns browser access off with disableAccess instead of saving.
 */
export const planRemoveRegistration = (
  current: BrowserAccess | undefined,
  id: string
): Result.Result<
  { readonly next: BrowserAccess | undefined; readonly disable: boolean },
  RegistrationNotFoundError
> => {
  const r = removeRegistration(current, id)
  switch (r.state) {
    case "not-found":
      return Result.fail(new RegistrationNotFoundError())
    case "disabled":
      return Result.succeed({ next: undefined, disable: true })
  }
  return Result.succeed({ next: r.next, disable: false })
}
