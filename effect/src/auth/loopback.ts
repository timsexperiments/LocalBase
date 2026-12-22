// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Where a request comes from (internal/auth/loopback.go). */
import { type AuthRequest, header, ipIsLoopback } from "./web.ts"
import { splitHostPort } from "../shared/address.ts"

/**
 * Headers that mark a request that came through a proxy or tunnel. Such a request also arrives from a
 * loopback socket when the proxy runs on this machine, so the socket alone says nothing about where the
 * person is.
 */
export const PROXY_HEADERS = [
  "Forwarded",
  "X-Forwarded-For",
  "X-Forwarded-Host",
  "X-Forwarded-Proto",
  "X-Real-Ip",
  "Cf-Connecting-Ip",
  "Cf-Ray",
  "Cf-Access-Jwt-Assertion"
]

/**
 * Whether an HTTP Host names this machine: localhost or a loopback address, with or without a port. Any
 * other name is refused, which is what stops DNS rebinding.
 */
export const loopbackHost = (hostport: string): boolean => {
  let host = splitHostPort(hostport)?.host ?? hostport
  if (host.startsWith("[")) host = host.slice(1)
  if (host.endsWith("]")) host = host.slice(0, -1)
  if ((host.endsWith(".") ? host.slice(0, -1) : host).toLowerCase() === "localhost") return true
  return ipIsLoopback(host)
}

/** Whether a request carries any proxy or tunnel header. */
export const proxied = (r: AuthRequest): boolean => PROXY_HEADERS.some((name) => header(r.headers, name) !== "")

/**
 * Whether a browser, if one sent this, sent it from this page's own origin. Clients that are not
 * browsers send neither header.
 */
export const sameOriginRequest = (r: AuthRequest): boolean => {
  const site = header(r.headers, "Sec-Fetch-Site")
  if (site !== "" && site !== "same-origin" && site !== "none") return false
  const origin = header(r.headers, "Origin")
  if (origin === "") return true
  // "null", or anything without a host of this request's, is another origin.
  const at = origin.indexOf("://")
  if (at < 0) return false
  const scheme = origin.slice(0, at)
  return (scheme === "http" || scheme === "https") && origin.slice(at + 3).toLowerCase() === r.host.toLowerCase()
}
