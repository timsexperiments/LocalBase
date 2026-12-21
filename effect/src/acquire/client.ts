// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The HTTP client imports use (internal/acquire/client.go): credentials added per request by that
 * request's own origin, so a redirect to another origin cannot carry them; every hop kept to the
 * network policy; HTTPS never redirected to plain HTTP; extra trust anchors from
 * LOCALBASE_DOWNLOAD_CA_FILE.
 */
import { Config, Data, Effect } from "effect"
import * as fs from "node:fs"
import * as https from "node:https"
import * as tls from "node:tls"
import { idleFetch } from "../idle/idle.ts"
import { type Agents, KEEPALIVE_MS, makeAgents, nodeRequest } from "../localhttp/nodeFetch.ts"
import { parse as goParse } from "../obs/goUrl.ts"
import * as netguard from "../netguard/netguard.ts"
import { goQuote } from "../termsafe/termsafe.ts"
import { AcquireError, allows, origin, type Profile, type Redactor, redactUrl, reserved, sets } from "./profiles.ts"

/** Stable codes for a source the policy refuses (DESIGN §31.2). */
export const CODE_PRIVATE_ADDRESS = "import_private_address"
export const CODE_ADDRESS_REFUSED = "import_address_refused"
export const CODE_LOCAL_PATH = "import_local_path"

/**
 * A source the policy refuses, or a limit an import met. Its message is written for whoever asked,
 * who may be on a phone and not the person running this computer, so through the API and the pages
 * it names no setting and nothing about the address.
 */
export class RefusedError extends Data.TaggedError("RefusedError")<{
  readonly code: string
  readonly message: string
}> {}

export const PRIVATE_ADDRESS_MESSAGE =
  "This address is on your local network. Ask whoever runs this computer to allow it."
export const ADDRESS_REFUSED_MESSAGE = "LocalBase does not download from this kind of address."
export const LOCAL_PATH_MESSAGE =
  "That is not a web address or a Hugging Face repository, and importing a file from this computer is off here. Ask whoever runs this computer to allow it."
/** For the person at this computer, who can allow it. */
export const PRIVATE_ADDRESS_ON_HOST =
  "This address is on your local network or this computer. To allow it, add --allow-private to this import, or run `local-base configure --allow-private-imports` to allow it for every import."

/** The refused destination in an error's cause chain, if there is one. */
export const blockedIn = (err: unknown): netguard.BlockedError | undefined => {
  for (let e: unknown = err, i = 0; e !== undefined && e !== null && i < 16; i++) {
    if (e instanceof netguard.BlockedError) return e
    e = typeof e === "object" && "cause" in e ? e.cause : undefined
  }
  return undefined
}

/** Turns a refused connection into what the person asking is told; any other error stays as it is. */
export const refusal = <E>(err: E, onHost: boolean): E | RefusedError => {
  const blocked = blockedIn(err)
  if (blocked === undefined) return err
  if (blocked.class === netguard.Never)
    return new RefusedError({ code: CODE_ADDRESS_REFUSED, message: ADDRESS_REFUSED_MESSAGE })
  if (onHost) return new RefusedError({ code: CODE_PRIVATE_ADDRESS, message: PRIVATE_ADDRESS_ON_HOST })
  return new RefusedError({ code: CODE_PRIVATE_ADDRESS, message: PRIVATE_ADDRESS_MESSAGE })
}

/** url.URL.Hostname: the host without brackets or port, "" when raw doesn't parse. */
export const hostnameOf = (raw: string): string => {
  const host = goParse(raw)?.host ?? ""
  if (host.startsWith("[")) {
    const end = host.indexOf("]")
    return end < 0 ? host.slice(1) : host.slice(1, end)
  }
  const colon = host.indexOf(":")
  return colon < 0 ? host : host.slice(0, colon)
}

/**
 * Keeps downloads to public addresses unless opted in. HF_ENDPOINT is named by the person running
 * LocalBase, so a private mirror there is allowed.
 */
export const importPolicy = (allowPrivate: boolean, hfEndpoint: string): netguard.Policy => {
  const host = hostnameOf(hfEndpoint)
  return host !== "" ? { allowPrivate, allowHosts: [host] } : { allowPrivate }
}

/**
 * An HTTPS download redirected to plain HTTP. It is refused, not offered for consent: the source
 * chose HTTPS, and a downgrade in the middle of a transfer is how a man in the middle would look.
 */
export class DowngradeError extends Data.TaggedError("DowngradeError")<{}> {
  override get message() {
    return "refusing a redirect from HTTPS to plain HTTP"
  }
}

/** Too many redirects for one request. */
export class RedirectLimitError extends Data.TaggedError("RedirectLimitError")<{}> {
  override get message() {
    return "too many redirects"
  }
}

/** Limits redirects and refuses HTTPS to HTTP downgrades anywhere in the chain. */
export const redirectPolicy = (
  next: string,
  via: ReadonlyArray<string>
): DowngradeError | RedirectLimitError | undefined => {
  if (via.length >= 10) return new RedirectLimitError()
  const scheme = (u: string) => goParse(u)?.scheme ?? ""
  if (via.some((v) => scheme(v) === "https") && scheme(next) !== "https") return new DowngradeError()
  return undefined
}

/** A failed request, as Go's *url.Error: the method, the URL and the reason (its cause). */
export class RequestError extends Data.TaggedError("RequestError")<{
  readonly op: string
  readonly url: string
  readonly cause: unknown
}> {
  override get message() {
    return `${this.op} ${goQuote(this.url)}: ${reasonOf(this.cause)}`
  }
}

const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/**
 * An error's text without URLs' secrets: a request error repeats the full URL, including signed
 * query values. A refused destination stays itself, so callers can tell it apart.
 */
export const redactErr = (err: unknown, red: Redactor | undefined): netguard.BlockedError | AcquireError => {
  const blocked = blockedIn(err)
  if (blocked !== undefined) return blocked
  let text = reasonOf(err)
  if (err instanceof RequestError) text = `${err.op} ${redactUrl(err.url)}: ${reasonOf(err.cause)}`
  if (red !== undefined) text = red.text(text)
  return err instanceof AcquireError && text === err.message ? err : new AcquireError({ message: text, cause: err })
}

/** A response and the URL that answered, after redirects (Go's resp.Request.URL). */
export interface Answer {
  readonly response: Response
  readonly url: string
}

export interface Send {
  readonly method?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
  /** How long the server may stay silent, for the answer and each read of its body. */
  readonly idleMs: number
}

/** Sends one request, following redirects as the import client does. */
export type Client = (url: string, init: Send) => Promise<Answer>

/** One hop, kept to the policy (tests: answers without the network). */
export type Hop = (url: URL, method: string, headers: Headers, signal: AbortSignal | undefined) => Promise<Response>

/** The scoped headers for one hop: the caller's, the profile's for its own origins, and the token. */
export const scopedHeaders = (
  base: Headers,
  hopOrigin: string,
  profile: Profile | undefined,
  hfToken: string,
  hfOrigins: ReadonlyArray<string>
): Headers => {
  const h = new Headers(base)
  // Remove anything a redirect could have copied over.
  h.delete("Authorization")
  h.delete("Cookie")
  if (profile !== undefined) {
    // The downloader's own headers are never a profile's, whatever a profile says.
    for (const name of Object.keys(profile.headers)) if (!reserved(name)) h.delete(name)
    if (allows(profile, hopOrigin)) {
      for (const [name, value] of Object.entries(profile.headers)) if (!reserved(name)) h.set(name, value)
    }
  }
  if (hfToken !== "" && hfOrigins.includes(hopOrigin) && (profile === undefined || !sets(profile, "Authorization"))) {
    h.set("Authorization", "Bearer " + hfToken)
  }
  return h
}

/** The origin of a request URL as Go's transport sees it: scheme and host as written, lower case. */
const hopOriginOf = (u: URL): string => origin(u.href) ?? `${u.protocol.slice(0, -1)}://${u.host.toLowerCase()}`

/** The guarded single hop: the policy's checks, a configured proxy, or a direct dial to allowed addresses. */
export const guardedHop = (policy: netguard.Policy, agents: Agents, ca: ReadonlyArray<string> | undefined): Hop => {
  const lookup = netguard.lookup(policy)
  return async (u, method, headers, signal) => {
    const op = method.slice(0, 1) + method.slice(1).toLowerCase()
    const refused = netguard.checkUrl(policy, u)
    if (refused !== undefined) throw new netguard.UrlError({ op, url: u.href, cause: refused })
    const proxy = netguard.proxyFor(u)
    if (proxy !== undefined) {
      return fetch(u, {
        method,
        headers,
        redirect: "manual",
        proxy: proxy.href,
        ...(ca !== undefined ? { tls: { ca: [...ca] } } : {}),
        ...(signal !== undefined ? { signal } : {})
      })
    }
    return nodeRequest({ url: u, method, headers, body: undefined, signal, lookup, agents })
  }
}

/**
 * A client that sends profile headers only to the profile's origins, and the Hugging Face token only
 * to the Hugging Face endpoint's origin plus the origins a "huggingface" auth profile names. hop is
 * how one request is sent (the guarded one by default).
 */
export const makeClient = (o: {
  readonly profile: Profile | undefined
  readonly hfToken: string
  readonly hfOrigins: ReadonlyArray<string>
  readonly hop: Hop
}): Client => {
  return async (url, init) => {
    const method = init.method ?? "GET"
    const op = method.slice(0, 1) + method.slice(1).toLowerCase()
    const base = new Headers(init.headers ?? {})
    const via: Array<string> = []
    let current = url
    for (;;) {
      let u: URL
      try {
        u = new URL(current)
      } catch (e) {
        throw new RequestError({ op, url: current, cause: e })
      }
      const headers = scopedHeaders(base, hopOriginOf(u), o.profile, o.hfToken, o.hfOrigins)
      const send = idleFetch(
        (input, i) => o.hop(new URL(String(input)), method, headers, i?.signal ?? undefined),
        init.idleMs
      )
      let res: Response
      try {
        res = await send(u.href, init.signal !== undefined ? { signal: init.signal } : {})
      } catch (e) {
        if (init.signal?.aborted === true) throw e
        throw e instanceof netguard.UrlError
          ? new RequestError({ op, url: current, cause: e.cause })
          : new RequestError({ op, url: current, cause: e })
      }
      const location = res.headers.get("location")
      if (location === null || ![301, 302, 303, 307, 308].includes(res.status)) return { response: res, url: current }
      await res.body?.cancel().catch(() => {})
      let next: string
      try {
        next = new URL(location, u).href
      } catch (e) {
        throw new RequestError({ op, url: current, cause: e })
      }
      via.push(current)
      const refused = redirectPolicy(next, via)
      if (refused !== undefined) throw new RequestError({ op, url: next, cause: refused })
      current = next
    }
  }
}

/**
 * The certificates in LOCALBASE_DOWNLOAD_CA_FILE (PEM) added to the system roots, for networks with
 * their own TLS CA (and tests). Validation stays on; this only adds trust anchors. Undefined when the
 * variable is unset or the file can't be read.
 */
export const extraRoots: Effect.Effect<ReadonlyArray<string> | undefined> = Config.String(
  "LOCALBASE_DOWNLOAD_CA_FILE"
).pipe(
  Effect.orElseSucceed(() => ""),
  Effect.map((path) => {
    if (path === "") return undefined
    try {
      const pem = fs.readFileSync(path, "utf8")
      if (!pem.includes("-----BEGIN CERTIFICATE-----")) return undefined
      return [...tls.rootCertificates, pem]
    } catch {
      return undefined
    }
  })
)

/** Agents for a guarded client, trusting ca when given. */
export const agentsFor = (ca: ReadonlyArray<string> | undefined): Agents =>
  ca === undefined
    ? makeAgents()
    : { ...makeAgents(), https: new https.Agent({ keepAlive: true, keepAliveMsecs: KEEPALIVE_MS, ca: [...ca] }) }

/** The import client for these credentials and this policy (Go's newClient). */
export const newClient = Effect.fn("acquire.newClient")(function* (
  profile: Profile | undefined,
  hfToken: string,
  hfExtra: ReadonlyArray<string>,
  allowPrivate: boolean,
  hfEndpoint: string
) {
  const ca = yield* extraRoots
  const hfOrig = origin(hfEndpoint) ?? ""
  return makeClient({
    profile,
    hfToken,
    hfOrigins: [hfOrig, ...hfExtra],
    hop: guardedHop(importPolicy(allowPrivate, hfEndpoint), agentsFor(ca), ca)
  })
})
