// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Which network addresses a download may reach. The check runs when a connection is made, on the
 * address actually being dialled, so it holds across redirects and for a name that resolves
 * differently than it did earlier.
 *
 * Bun's fetch cannot be told how to resolve a name, so a guarded request that goes direct is made
 * with node:http(s), whose `lookup` hook sees every address before it is dialled; one that goes
 * through a configured proxy uses fetch, since the proxy resolves the name and {@link checkUrl} is
 * then what protects it.
 */
import { Data, Effect, Layer } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import * as dns from "node:dns"
import type { LookupAddress, LookupAllOptions, LookupOneOptions } from "node:dns"
import { networkInterfaces } from "node:os"
import { makeAgents, nodeRequest, requestParts } from "../localhttp/nodeFetch.ts"
import { quoted } from "../termsafe/termsafe.ts"
import { contains, isLoopback, parseAddr, parsePrefix, unmap, type Addr, type Prefix } from "./addr.ts"
import { splitHostPort } from "../shared/address.ts"

/** What an address is to a download. */
export type Class = "public" | "private" | "never"

/** Always allowed. */
export const Public: Class = "public"
/** This machine and its networks: allowed only by opt-in. */
export const Private: Class = "private"
/**
 * Allowed by nothing: link-local and cloud metadata services, multicast, and addresses that are not
 * real destinations. No LAN mirror lives there, and metadata services hand out credentials.
 */
export const Never: Class = "never"

const NEVER = [
  "0.0.0.0/8", // "this network"
  "169.254.0.0/16", // link-local, including 169.254.169.254
  "192.0.0.0/24", // IETF protocol assignments, including 192.0.0.192
  "192.0.2.0/24", // documentation
  "198.18.0.0/15", // benchmarking
  "198.51.100.0/24", // documentation
  "203.0.113.0/24", // documentation
  "224.0.0.0/4", // multicast
  "240.0.0.0/4", // reserved, including broadcast
  "100.100.100.200/32", // Alibaba Cloud metadata
  "168.63.129.16/32", // Azure wire server, in a public range
  "::/128", // unspecified
  "fe80::/10", // link-local
  "ff00::/8", // multicast
  "2001::/32", // Teredo: carries an IPv4 address it can reach
  "2001:db8::/32", // documentation
  "2002::/16", // 6to4: carries an IPv4 address
  "64:ff9b:1::/48", // local-use NAT64: carries an IPv4 address of this network
  "fec0::/10", // site-local, deprecated
  "fd00:ec2::254/128" // AWS metadata
].map(parsePrefix)

const PRIVATE = [
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "::1/128",
  "fc00::/7"
].map(parsePrefix)

/**
 * NAT64 carries an IPv4 address in its last 32 bits, and is how an IPv6-only network reaches every
 * public IPv4 site, so it is judged by what it carries.
 */
const NAT64 = parsePrefix("64:ff9b::/96")
/** The deprecated IPv4-compatible form: never a real destination. */
const COMPAT = parsePrefix("::/96")

/** This computer's own addresses and the networks they are on, public ones included. */
const onOwnNetwork = (a: Addr): boolean =>
  Object.values(networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .some(({ cidr }) => cidr !== null && contains(parsePrefix(cidr), a))

/** What an address is. A string that isn't an address is never reachable. */
export const classify = (ip: Addr | string | undefined): Class => {
  const parsed = typeof ip === "string" ? parseAddr(ip) : ip
  if (parsed === undefined || (parsed.length !== 4 && parsed.length !== 16)) return Never
  const a = unmap(parsed)
  if (contains(NAT64, a)) return classify(a.slice(12))
  if (a.length === 16 && contains(COMPAT, a) && !isLoopback(a)) return Never
  if (NEVER.some((p) => contains(p, a))) return Never
  if (PRIVATE.some((p) => contains(p, a)) || onOwnNetwork(a)) return Private
  return Public
}

export class BlockedError extends Data.TaggedError("BlockedError")<{
  readonly host: string
  readonly class: Class
  readonly scheme?: string
}> {
  override get message() {
    if (this.scheme !== undefined)
      return `refusing to open a ${this.scheme}: address: downloads use only http and https`
    return this.class === Never
      ? `refusing to connect to ${this.host}: downloads never use link-local, metadata or reserved addresses`
      : `refusing to connect to ${this.host}: it is a private or local address`
  }
}

/** Resolves a name to every address it has (tests: names that resolve as told). */
export type Resolver = (host: string) => Promise<ReadonlyArray<LookupAddress>>

/** What a client may reach. */
export interface Policy {
  /** The explicit opt-in to private addresses, for a LAN mirror. */
  readonly allowPrivate?: boolean
  /**
   * Hosts the person running LocalBase named themselves, in the environment or the configuration: a
   * Hugging Face mirror, a feed. Matched by the name in the URL, and may be private. Keep them out of
   * reach of anything a request can set.
   */
  readonly allowHosts?: ReadonlyArray<string>
  /** For tests; the system resolver by default. */
  readonly resolver?: Resolver
}

const normalHost = (h: string) => {
  const lower = h.toLowerCase()
  return lower.endsWith(".") ? lower.slice(0, -1) : lower
}

const allowsHost = (p: Policy, host: string, extra: ReadonlyArray<string> = []) => {
  const want = normalHost(host)
  return [...(p.allowHosts ?? []), ...extra].some((h) => normalHost(h) === want)
}

const check = (p: Policy, host: string, ip: Addr | string, extra: ReadonlyArray<string> = []) => {
  const c = classify(ip)
  if (c === Public || allowsHost(p, host, extra)) return undefined
  if (c === Private && p.allowPrivate === true) return undefined
  return new BlockedError({ host, class: c })
}

/** An unsigned integer: decimal, 0x hex, 0o or leading-0 octal, 0b binary, with underscores. */
const parseUintBase0 = (s: string): bigint | undefined => {
  let base = 10
  let digits = s
  let prefixed = false
  if (/^0[xX]/.test(s)) [base, digits, prefixed] = [16, s.slice(2), true]
  else if (/^0[oO]/.test(s)) [base, digits, prefixed] = [8, s.slice(2), true]
  else if (/^0[bB]/.test(s)) [base, digits, prefixed] = [2, s.slice(2), true]
  else if (s.length > 1 && s[0] === "0") [base, digits, prefixed] = [8, s.slice(1), true]
  if (digits.includes("_")) {
    if ((!prefixed && digits.startsWith("_")) || digits.endsWith("_") || digits.includes("__")) return undefined
    digits = digits.replaceAll("_", "")
  }
  if (digits === "") return prefixed && base === 8 && s === "0" ? 0n : undefined
  const valid = { 2: /^[01]+$/, 8: /^[0-7]+$/, 10: /^[0-9]+$/, 16: /^[0-9a-fA-F]+$/ }[base]
  if (valid === undefined || !valid.test(digits)) return undefined
  let n = 0n
  for (const ch of digits) n = n * BigInt(base) + BigInt(parseInt(ch, base))
  return n < 1n << 64n ? n : undefined
}

/**
 * The forms an IPv4 address can take besides dotted decimal: fewer parts (127.1), hexadecimal
 * (0x7f.0.0.1), octal (0177.0.0.1) and one number (2130706433). Some resolvers and proxies accept
 * them, so they must not pass as names.
 */
export const looseIPv4 = (host: string): Addr | undefined => {
  const parts = host.split(".")
  if (parts.length > 4) return undefined
  const vals: Array<bigint> = []
  for (const p of parts) {
    const v = parseUintBase0(p)
    if (v === undefined) return undefined
    vals.push(v)
  }
  let n = 0n
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i] ?? 0n
    if (i === vals.length - 1) {
      if (v >= 1n << BigInt(8 * (5 - vals.length))) return undefined
      n |= v
    } else {
      if (v > 255n) return undefined
      n |= v << BigInt(24 - 8 * i)
    }
  }
  return new Uint8Array([
    Number((n >> 24n) & 0xffn),
    Number((n >> 16n) & 0xffn),
    Number((n >> 8n) & 0xffn),
    Number(n & 0xffn)
  ])
}

/** A host written as an address, in any form, if it is one. */
export const literal = (host: string): Addr | undefined => {
  let h = host.replace(/^\[+|\]+$/g, "")
  const pct = h.indexOf("%")
  if (pct >= 0) h = h.slice(0, pct)
  return parseAddr(h) ?? looseIPv4(h.endsWith(".") ? h.slice(0, -1) : h)
}

const LOCAL_SUFFIXES = ["localhost", "local", "internal", "intranet", "lan", "home.arpa"]

const localName = (host: string) => {
  const h = normalHost(host)
  return LOCAL_SUFFIXES.some((s) => h === s || h.endsWith("." + s))
}

const DOWNLOAD_PROTOCOLS = ["http:", "https:"]

/** The host without brackets or port. */
const hostname = (u: URL) => u.hostname.replace(/^\[|\]$/g, "")

/**
 * Refuses a destination that can be judged without connecting: a scheme other than http and https
 * (Bun's fetch also reads files and data URLs), an address in any form, or a name that only exists locally. This is what protects a request going through a proxy, which resolves
 * the name itself. A URL that doesn't parse is refused: nothing can fetch it to judge.
 */
export const checkUrl = (p: Policy, url: URL | string): BlockedError | undefined => {
  let u: URL
  try {
    u = typeof url === "string" ? new URL(url) : url
  } catch {
    return new BlockedError({ host: String(url), class: Never })
  }
  const host = hostname(u)
  if (!DOWNLOAD_PROTOCOLS.includes(u.protocol))
    return new BlockedError({ host, class: Never, scheme: u.protocol.slice(0, -1) })
  if (allowsHost(p, host)) return undefined
  const ip = literal(host)
  if (ip !== undefined) return check(p, host, ip)
  if (localName(host) && p.allowPrivate !== true) return new BlockedError({ host, class: Private })
  return undefined
}

/** Whether an error, or anything in its cause chain, is a refused destination. */
export const isBlocked = (err: unknown): boolean => {
  for (let e: unknown = err, i = 0; e !== undefined && e !== null && i < 16; i++) {
    if (e instanceof BlockedError) return true
    e = typeof e === "object" && "cause" in e ? e.cause : undefined
  }
  return false
}

// ---- proxies

/** Read at each use, as Bun's fetch reads the proxy it applies. */
const proxyVariable = (name: string) => process.env[name] || undefined
const env = (...names: Array<string>) => names.map(proxyVariable).find((v) => v !== undefined)

const proxyUrl = (raw: string): URL | undefined => {
  try {
    return new URL(raw.includes("://") ? raw : `http://${raw}`)
  } catch {
    return undefined
  }
}

/**
 * The proxies this process is configured to use: connecting to one is not a request for what lies
 * behind it, which checkUrl has already judged.
 */
export const proxyHosts = (): Array<string> =>
  ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]
    .map(proxyVariable)
    .filter((v) => v !== undefined)
    .map(proxyUrl)
    .filter((u): u is URL => u !== undefined && hostname(u) !== "")
    .map(hostname)

/** An IP address, unmapped so that comparing two ignores the IPv4-in-IPv6 form. */
const parseIP = (s: string): Addr | undefined => {
  const a = s.includes("%") ? undefined : parseAddr(s)
  return a === undefined ? undefined : unmap(a)
}

/** An IPv4-mapped prefix judges IPv4 addresses by the bits past the first 96. */
const parseCIDR = (s: string): Prefix | undefined => {
  const slash = s.indexOf("/")
  if (slash < 0) return undefined
  const ip = s.slice(0, slash)
  const mask = s.slice(slash + 1)
  if (ip.includes("%") || !/^[0-9]+$/.test(mask)) return undefined
  const addr = parseAddr(ip)
  if (addr === undefined) return undefined
  const bits = Number(mask)
  if (bits > 8 * addr.length) return undefined
  const v4 = unmap(addr)
  return { addr: v4, bits: v4.length !== addr.length ? Math.max(0, bits - 96) : bits }
}

/**
 * Whether NO_PROXY sends this host direct: "*" for everything; a CIDR or an address (optionally with a port)
 * for an address host; a name for itself and every name below it; ".name" or "*.name" only for the names
 * below it. A name entry never matches an address.
 */
const noProxy = (host: string, port: string): boolean => {
  const list = env("NO_PROXY", "no_proxy")
  if (list === undefined) return false
  const h = host.trim().toLowerCase()
  const ip = parseIP(h)
  for (const raw of list.split(",")) {
    const entry = raw.trim().toLowerCase()
    if (entry === "") continue
    if (entry === "*") return true
    const cidr = parseCIDR(entry)
    if (cidr !== undefined) {
      if (ip !== undefined && contains(cidr, ip)) return true
      continue
    }
    const split = splitHostPort(entry)
    if (split !== undefined && split.host === "") continue
    let phost = split?.host ?? entry
    const pport = split?.port ?? ""
    const portOk = pport === "" || pport === port
    const pip = parseIP(phost)
    if (pip !== undefined) {
      if (ip !== undefined && portOk && pip.length === ip.length && pip.every((b, i) => b === ip[i])) return true
      continue
    }
    if (phost === "") continue
    if (phost.startsWith("*.")) phost = phost.slice(1)
    const matchHost = !phost.startsWith(".")
    if (matchHost) phost = "." + phost
    if (ip === undefined && portOk && (h.endsWith(phost) || (matchHost && h === phost.slice(1)))) return true
  }
  return false
}

/**
 * The proxy for u: HTTP_PROXY or HTTPS_PROXY by scheme, none for a host NO_PROXY names, and none for
 * localhost or a loopback address.
 */
export const proxyFor = (u: URL): URL | undefined => {
  const raw = u.protocol === "https:" ? env("HTTPS_PROXY", "https_proxy") : env("HTTP_PROXY", "http_proxy")
  if (raw === undefined) return undefined
  const host = hostname(u)
  if (host === "localhost") return undefined
  const ip = parseAddr(host)
  if (ip !== undefined && isLoopback(ip)) return undefined
  const port = u.port !== "" ? u.port : u.protocol === "https:" ? "443" : "80"
  if (noProxy(host, port)) return undefined
  return proxyUrl(raw)
}

// ---- the dial

const systemResolver: Resolver = (host) => dns.promises.lookup(host, { all: true })

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | Array<LookupAddress>,
  family?: number
) => void

/**
 * A node `lookup` hook that keeps to the policy: every address a name resolves to is judged, and
 * only those allowed are dialled. When none is, the dial fails with the refusal.
 */
export const lookup =
  (p: Policy) =>
  (host: string, options: LookupOneOptions | LookupAllOptions | number, callback: LookupCallback): void => {
    const resolve = p.resolver ?? systemResolver
    const proxies = proxyHosts()
    const all = typeof options === "object" && options.all === true
    const family = typeof options === "number" ? options : typeof options === "object" ? options.family : undefined
    resolve(host).then(
      (addresses) => {
        let refused: BlockedError | undefined
        const allowed = addresses.filter((a) => {
          if (family === 4 || family === 6) {
            if (a.family !== family) return false
          }
          const err = check(p, host, a.address, proxies)
          if (err !== undefined) refused = err
          return err === undefined
        })
        const first = allowed[0]
        if (first === undefined) {
          const err = refused ?? Object.assign(new Error(`lookup ${host}: no such host`), { code: "ENOTFOUND" })
          callback(err as NodeJS.ErrnoException, all ? [] : "", undefined)
          return
        }
        if (all) callback(null, allowed)
        else callback(null, first.address, first.family)
      },
      (err: NodeJS.ErrnoException) => callback(err, all ? [] : "", undefined)
    )
  }

const MAX_REDIRECTS = 10

/** The redirect limit's refusal: the 11th request of one call is not sent. */
export class RedirectLimitError extends Data.TaggedError("RedirectLimitError")<{ readonly limit: number }> {
  override get message() {
    return `stopped after ${this.limit} redirects`
  }
}

/**
 * A failed call: the method, the URL and the reason, as in
 * `Get "https://example.com/x": refusing to connect to …`. The reason stays the cause, so
 * {@link isBlocked} still sees a refusal.
 */
export class UrlError extends Data.TaggedError("UrlError")<{
  readonly op: string
  readonly url: string
  readonly cause: Error
}> {
  override get message() {
    return `${this.op} ${quoted(this.url)}: ${this.cause.message}`
  }
}

/** "GET" reads "Get". */
const urlErrorOp = (method: string) => method.slice(0, 1) + method.slice(1).toLowerCase()

/** The URL with its password masked, for errors. */
const stripPassword = (u: URL) => {
  if (u.password === "") return u.href
  const masked = new URL(u.href)
  masked.password = "***"
  return masked.href
}
const SENSITIVE = ["authorization", "www-authenticate", "cookie", "cookie2", "proxy-authorization"]

/** Whether sensitive headers follow a redirect from origin to target: the same host, or below it. */
const sameOrSubdomain = (from: URL, to: URL) => {
  const a = hostname(from).toLowerCase()
  const b = hostname(to).toLowerCase()
  return a === b || b.endsWith("." + a)
}

/**
 * A fetch that keeps to the policy: every URL, the first and each redirect, passes {@link checkUrl};
 * a direct connection dials only addresses the policy allows; a request through a configured proxy
 * goes to the proxy. At most 10 redirects, a 301/302/303 becomes a GET without a body, and
 * credentials are not carried to another host. `redirect: "manual"` returns the 3xx.
 */
export const makeFetch = (p: Policy): typeof globalThis.fetch => {
  const agents = makeAgents()
  const policyLookup = lookup(p)
  const guarded = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const parts = await requestParts(input, init)
    let { url: u, method, body } = parts
    const { headers, signal } = parts
    const follow = (init?.redirect ?? "follow") === "follow"
    const op = urlErrorOp(method)
    for (let hop = 0; ; hop++) {
      const refused = checkUrl(p, u)
      if (refused !== undefined) throw new UrlError({ op, url: stripPassword(u), cause: refused })
      const proxy = proxyFor(u)
      const res = await (
        proxy !== undefined
          ? fetch(u, {
              method,
              headers,
              redirect: "manual",
              proxy: proxy.href,
              ...(body !== undefined ? { body } : {}),
              ...(signal !== undefined ? { signal } : {})
            })
          : nodeRequest({ url: u, method, headers, body, signal, lookup: policyLookup, agents })
      ).catch((err: unknown) => {
        // A dial refusal is wrapped like any failed call; other failures (a cancel above all) stay as they are.
        throw isBlocked(err) && err instanceof Error ? new UrlError({ op, url: stripPassword(u), cause: err }) : err
      })
      const location = res.headers.get("location")
      if (!follow || location === null || ![301, 302, 303, 307, 308].includes(res.status)) return res
      await res.body?.cancel()
      if (hop + 1 >= MAX_REDIRECTS)
        throw new UrlError({ op, url: location, cause: new RedirectLimitError({ limit: MAX_REDIRECTS }) })
      const next = new URL(location, u)
      if (!sameOrSubdomain(u, next)) for (const name of SENSITIVE) headers.delete(name)
      if (res.status === 301 || res.status === 302 || res.status === 303) {
        if (method !== "GET" && method !== "HEAD") method = "GET"
        body = undefined
        headers.delete("content-type")
        headers.delete("content-length")
      }
      u = next
    }
  }
  return Object.assign(guarded, { preconnect: () => {} }) as typeof globalThis.fetch
}

/** An HttpClient that keeps to the policy: the fetch client, sending through {@link makeFetch}. */
export const client = (p: Policy): Effect.Effect<HttpClient.HttpClient> => {
  const guarded = makeFetch(p)
  return Effect.gen(function* () {
    const base = yield* HttpClient.HttpClient
    return HttpClient.transformResponse(base, (response) =>
      Effect.provideService(response, FetchHttpClient.Fetch, guarded)
    )
  }).pipe(Effect.provide(FetchHttpClient.layer))
}

export const layer = (p: Policy): Layer.Layer<HttpClient.HttpClient> => Layer.effect(HttpClient.HttpClient, client(p))
