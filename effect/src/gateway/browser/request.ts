// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A request as the browser layer reads it, from what a server gives: the web `Request`, the peer
 * (Go's RemoteAddr) and the listener it arrived on (http.LocalAddrContextKey), which the loopback
 * rule reads.
 */
import type { AuthRequest } from "../../auth/web.ts"
import { joinHostPort } from "../../shared/address.ts"

export interface SocketAddress {
  readonly address: string
  readonly port: number
}

/** The AuthRequest of a web Request: its target (path and query), Host, headers and body. */
export const fromWeb = (
  req: Request,
  peer: SocketAddress | null | undefined,
  local: SocketAddress | undefined
): AuthRequest => {
  const u = new URL(req.url)
  return {
    method: req.method,
    url: u.pathname + u.search,
    host: req.headers.get("host") ?? u.host,
    headers: req.headers,
    remoteAddr: peer === null || peer === undefined ? undefined : joinHostPort(peer.address, String(peer.port)),
    localAddr: local,
    body: req.body ?? undefined
  }
}
