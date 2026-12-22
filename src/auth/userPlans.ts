// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The user rules both callers apply: what an invitation says. Changing
 * roles, enabling, disabling and removing someone live in users.ts.
 */
import { Effect } from "effect"
import type { BrowserAccess } from "./access.ts"
import { type EmailConfig, sendEmail } from "./email.ts"
import type { User } from "./users.ts"

/** Where an invited person signs in: the browser origin's sign-in page. */
export const invitationSignIn = (cfg: BrowserAccess): string => cfg.origin + "/app/login"

/** An invitation's subject and body. */
export const invitation = (signIn: string): readonly [string, string] => [
  "You were invited to LocalBase",
  "You were invited to LocalBase. Sign in here:\n\n" + signIn
]

export interface Invited {
  readonly user: User
  readonly signInUrl: string
  /** undefined when no email was asked for. */
  readonly delivery: EmailConfig | undefined
}

/** Emails an invitation if one was asked for, and says whether it went, without the mail server's words. */
export const sendInvitation = ({ user, signInUrl, delivery }: Invited): Effect.Effect<boolean> => {
  if (delivery === undefined) return Effect.succeed(false)
  const [subject, body] = invitation(signInUrl)
  return sendEmail(delivery, user.email, subject, body).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false)
  )
}
