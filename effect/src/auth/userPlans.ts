// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The user rules both callers apply (internal/auth/user_plans.go): what an invitation says. Changing
 * roles, enabling, disabling and removing someone live in users.ts.
 */
import type { BrowserAccess } from "./access.ts"
import { type EmailConfig, sendEmail } from "./email.ts"

/** Where an invited person signs in: the browser origin's sign-in page. */
export const invitationSignIn = (cfg: BrowserAccess): string => cfg.origin + "/app/login"

/** An invitation's subject and body. */
export const invitation = (signIn: string): readonly [string, string] => [
  "You were invited to LocalBase",
  "You were invited to LocalBase. Sign in here:\n\n" + signIn
]

/**
 * Emails an invitation to sign in at signIn. A caller sends it after the person is invited, and
 * reports whether it went (emailDelivered) without the server's words.
 */
export const sendInvitation = (delivery: EmailConfig, to: string, signIn: string) => {
  const [subject, body] = invitation(signIn)
  return sendEmail(delivery, to, subject, body)
}
