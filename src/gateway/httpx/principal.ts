// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Who a request acts as. */
import { Context, Effect } from "effect"
import { ANONYMOUS, type Principal } from "../../auth/auth.ts"

/** The principal the auth middleware resolved. */
export const CurrentPrincipal: Context.Reference<Principal | undefined> = Context.Reference<Principal | undefined>(
  "localbase/gateway/httpx/Principal",
  { defaultValue: () => undefined }
)

/** The browser identity a forwarded /app/api request runs as. */
export const BrowserPrincipal: Context.Reference<Principal | undefined> = Context.Reference<Principal | undefined>(
  "localbase/gateway/httpx/BrowserPrincipal",
  { defaultValue: () => undefined }
)

/** The request's resolved principal, or anonymous. */
export const principalFrom: Effect.Effect<Principal> = Effect.map(CurrentPrincipal, (p) => p ?? ANONYMOUS)
