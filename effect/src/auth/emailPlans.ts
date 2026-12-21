// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The email delivery rules both callers apply (internal/auth/email_plans.go). Configuring email
 * delivery has no plan: it never reads the current file, so it can replace one that can't be read,
 * and validateEmail is its whole check.
 */
import { Data, Effect } from "effect"
import type { BrowserAccess } from "./access.ts"
import { EmailNotConfiguredError } from "./accessPlans.ts"
import { type EmailConfig, emailJSON, loadEmail, sendEmail } from "./email.ts"

/** A magic-link registration needs email delivery, so it can't be disabled. */
export class EmailInUseError extends Data.TaggedError("EmailInUseError")<{ readonly message: string }> {
  constructor() {
    super({ message: "email delivery is in use by a magic-link registration" })
  }
}

/** Email delivery may be disabled under access, the browser access configuration: not while a magic link needs it. */
export const checkDisableEmail = (access: BrowserAccess | undefined): EmailInUseError | undefined => {
  if (access !== undefined && access.provider.kind === "direct") {
    if (access.provider.registrations.some((r) => r.kind === "magic-link")) return new EmailInUseError()
  }
  return undefined
}

/** Whether next differs from current in what a save would keep: every field, exactly. */
export const emailChanged = (current: EmailConfig | undefined, next: EmailConfig | undefined): boolean => {
  if (current === undefined || next === undefined) return current !== next
  return emailJSON(current) !== emailJSON(next)
}

/**
 * email-delivery.json is there and can't be read. message is loadEmail's own words, which say what to
 * do. It is the machine's state, not a request's fault.
 */
export class EmailLoadError extends Data.TaggedError("EmailLoadError")<{ readonly message: string }> {}

/**
 * Email delivery for something that needs it: EmailNotConfiguredError when there is none, and
 * EmailLoadError when the file can't be read, so a broken file never reads as "not configured".
 */
export const requireEmail = Effect.fn("auth.requireEmail")(function* (rootDir: string) {
  const c = yield* loadEmail(rootDir).pipe(Effect.mapError((e) => new EmailLoadError({ message: e.message })))
  if (c === undefined) return yield* new EmailNotConfiguredError()
  return c
})

/** The test email's subject and body. */
export const testEmail = (): readonly [string, string] => [
  "LocalBase email delivery test",
  "LocalBase successfully sent this test email."
]

/** Sends the email that shows delivery works. */
export const sendTestEmail = (c: EmailConfig, to: string) => {
  const [subject, body] = testEmail()
  return sendEmail(c, to, subject, body)
}
