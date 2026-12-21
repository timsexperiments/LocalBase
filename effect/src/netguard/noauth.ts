// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * --no-auth gives anyone who can reach the gateway every permission, so it is only allowed when the
 * gateway binds loopback (internal/netguard/noauth.go). Only the gateway's listener needs checking:
 * backends always bind loopback, and --no-auth is the only way to turn authentication off.
 */
import { Data, Effect } from "effect"
import * as dns from "node:dns"
import { goQuote } from "../termsafe/termsafe.ts"
import { isLoopback, parseAddr } from "./addr.ts"

/** A --no-auth gateway that would reach beyond loopback. A command line answers it as bad input. */
export class NoAuthRefusal extends Data.TaggedError("NoAuthRefusal")<{ readonly message: string }> {}

/** Every address a name resolves to (tests: names that resolve as told). */
export type Lookup = (host: string) => Promise<ReadonlyArray<string>>

const systemLookup: Lookup = async (host) => (await dns.promises.lookup(host, { all: true })).map((a) => a.address)

/** net.ParseIP, which reads IPv4-mapped forms and no zone. */
const parseIP = (s: string) => (s.includes("%") ? undefined : parseAddr(s))

/**
 * Whether binding host can only reach loopback addresses: 127.0.0.0/8, ::1, localhost, or a name that
 * resolves only to those. An empty host binds every interface, so it is not.
 */
export const hostIsLoopback = (host: string, lookup: Lookup = systemLookup): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const h = host.trim().replace(/^\[/, "").replace(/\]$/, "")
    if (h === "") return false
    if ((h.endsWith(".") ? h.slice(0, -1) : h).toLowerCase() === "localhost") return true
    const ip = parseIP(h)
    if (ip !== undefined) return isLoopback(ip)
    const ips = yield* Effect.tryPromise(() => lookup(h)).pipe(
      Effect.timeout("3 seconds"),
      Effect.orElseSucceed((): ReadonlyArray<string> => [])
    )
    if (ips.length === 0) return false
    return ips.every((a) => {
      const parsed = parseIP(a)
      return parsed !== undefined && isLoopback(parsed)
    })
  }).pipe(Effect.withSpan("netguard.hostIsLoopback"))

/** Refuses a --no-auth gateway that would bind beyond loopback. */
export const noAuthHost = Effect.fn("netguard.noAuthHost")(function* (host: string, lookup?: Lookup) {
  if (yield* hostIsLoopback(host, lookup)) return
  return yield* new NoAuthRefusal({
    message: `Refusing --no-auth: the gateway would bind ${goQuote(host)}, which is not a loopback address, and without authentication anyone who can reach it gets full access. Bind loopback (--host 127.0.0.1), or remove --no-auth and use an API key.`
  })
})

/** The address a listener really bound: a TCP address and port, or a socket path. */
export type ListenAddress = { readonly address: string; readonly port: number } | string

/** net.Addr.String: host:port, with IPv6 in brackets. */
export const formatAddress = (addr: ListenAddress): string =>
  typeof addr === "string"
    ? addr
    : addr.address.includes(":")
      ? `[${addr.address}]:${addr.port}`
      : `${addr.address}:${addr.port}`

/**
 * The last check, on the address really bound: a name can resolve differently between the check and
 * the bind.
 */
export const noAuthListener = (addr: ListenAddress): NoAuthRefusal | undefined => {
  if (typeof addr !== "string") {
    const ip = parseIP(addr.address)
    if (ip !== undefined && isLoopback(ip)) return undefined
  }
  return new NoAuthRefusal({
    message: `Refusing --no-auth: the gateway bound ${formatAddress(addr)}, which is not a loopback address.`
  })
}
