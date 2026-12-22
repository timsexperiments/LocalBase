// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Why a --no-auth gateway, which acts with no credential, refuses some requests. */
import { loopbackHost, proxied, sameOriginRequest } from "../auth/loopback.ts"
import type { AuthRequest } from "../auth/web.ts"

const apiPath = (p: string): boolean =>
  p.startsWith("/v1/") || p.startsWith("/_localbase/") || p.startsWith("/app/api/") || p === "/app/session"

/** "" when the request is allowed. One with no Host at all is not from a browser, nor from a rebinding page. */
export const noAuthRefusal = (r: AuthRequest, path: string): string => {
  if (r.host !== "" && !loopbackHost(r.host)) {
    return "This gateway runs with --no-auth, so it only answers requests addressed to this computer (127.0.0.1 or localhost)."
  }
  if (proxied(r)) {
    return "This gateway runs with --no-auth, which is for local development only and must never be put behind a proxy or tunnel."
  }
  if (apiPath(path) && !sameOriginRequest(r)) {
    return "This gateway runs with --no-auth, so its API only answers its own pages and clients that are not browsers."
  }
  return ""
}
