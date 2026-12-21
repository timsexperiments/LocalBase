// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Who a request acts as (internal/gateway/httpx/principal.go, browser.go). The browser layer runs an
 * API route as the signed-in browser's identity by providing {@link BrowserPrincipal}; the gateway's
 * auth puts the resolved principal in {@link CurrentPrincipal}.
 */
import { Context, Effect } from "effect"
import { ANONYMOUS, type Principal } from "../../auth/auth.ts"

/** The principal the auth middleware resolved (PrincipalKey). */
export const CurrentPrincipal: Context.Reference<Principal | undefined> = Context.Reference<Principal | undefined>(
  "localbase/gateway/httpx/Principal",
  { defaultValue: () => undefined }
)

/** The browser identity a forwarded /app/api request runs as (BrowserPrincipalKey). */
export const BrowserPrincipal: Context.Reference<Principal | undefined> = Context.Reference<Principal | undefined>(
  "localbase/gateway/httpx/BrowserPrincipal",
  { defaultValue: () => undefined }
)

/** The request's resolved principal, or anonymous (PrincipalFrom). */
export const principalFrom: Effect.Effect<Principal> = Effect.map(CurrentPrincipal, (p) => p ?? ANONYMOUS)
