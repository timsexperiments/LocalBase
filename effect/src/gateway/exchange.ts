// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a request carries besides the HttpServerRequest, and conversions between the request shapes. */
import { Context, Option } from "effect"
import { HttpServerRequest } from "effect/http"
import type { AuthRequest } from "../auth/web.ts"
import type { SocketAddress } from "./browser/request.ts"

/** The origin of a request made inside the gateway (an in-process call, a run's inner request). */
export const INNER_ORIGIN = "http://localbase.internal"

export interface Exchange {
  /** The peer, "ip:port". */
  readonly peer: string | undefined
  /** The listener it arrived on. */
  readonly local: SocketAddress | undefined
  readonly tls: boolean
  /** The route the request reached: forwarded requests copy theirs back. */
  pattern: string
  /** Sees each piece of the body a handler reads (the audit's copy). */
  readonly taps: Set<(chunk: Uint8Array) => void>
  /** Aborted when the client goes away. */
  readonly signal: AbortSignal | undefined
}

export const CurrentExchange: Context.Reference<Exchange | undefined> = Context.Reference<Exchange | undefined>(
  "localbase/gateway/Exchange",
  { defaultValue: () => undefined }
)

export const newExchange = (o: Partial<Omit<Exchange, "pattern" | "taps">> = {}): Exchange => ({
  peer: o.peer,
  local: o.local,
  tls: o.tls ?? false,
  pattern: "",
  taps: new Set(),
  signal: o.signal
})

/** The request's headers as the auth helpers read them. */
export const headersOf = (
  req: HttpServerRequest.HttpServerRequest
): Headers | Readonly<Record<string, string | undefined>> =>
  req.source instanceof Request ? req.source.headers : (req.headers as Readonly<Record<string, string | undefined>>)

/** The AuthRequest of a gateway request, with what the exchange knows of its connection. */
export const authRequestOf = (req: HttpServerRequest.HttpServerRequest, ex: Exchange | undefined): AuthRequest => {
  const source = req.source instanceof Request ? req.source : undefined
  return {
    method: req.method,
    url: req.url,
    host: req.headers["host"] ?? "",
    headers: source?.headers ?? new Headers(req.headers as Record<string, string>),
    remoteAddr: ex?.peer,
    localAddr: ex?.local,
    body: source?.body ?? undefined
  }
}

/** The address part of "ip:port". */
const hostOf = (hostport: string | undefined): string | undefined => {
  if (hostport === undefined) return undefined
  if (hostport.startsWith("[")) return hostport.slice(1, hostport.indexOf("]"))
  const i = hostport.lastIndexOf(":")
  return i < 0 ? hostport : hostport.slice(0, i)
}

/** A gateway request made from an AuthRequest (a forwarded request). */
export const requestOf = (r: AuthRequest, signal: AbortSignal | undefined): HttpServerRequest.HttpServerRequest => {
  const headers = new Headers()
  const h = r.headers
  if (h instanceof Headers) h.forEach((v, k) => headers.append(k, v))
  else for (const [k, v] of Object.entries(h)) if (v !== undefined) headers.append(k, v)
  if (!headers.has("host") && r.host !== "") headers.set("host", r.host)
  const bodied = r.method !== "GET" && r.method !== "HEAD" && r.body !== undefined
  const init: RequestInit & { duplex?: "half" } = { method: r.method, headers }
  if (bodied) {
    init.body = r.body
    init.duplex = "half"
  }
  if (signal !== undefined) init.signal = signal
  const peer = hostOf(r.remoteAddr)
  return HttpServerRequest.fromWeb(new Request(INNER_ORIGIN + r.url, init)).modify({
    url: r.url,
    remoteAddress: peer === undefined ? Option.none() : Option.some(peer)
  })
}
