// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * One HTTP request through node:http(s), answered as a web Response.
 *
 * Bun's fetch always honours HTTP_PROXY and HTTPS_PROXY, even for loopback, and cannot be told how to
 * resolve a name. node:http in Bun does neither: it connects where it is told, and resolves names
 * through the `lookup` it is given. localhttp (no proxy) and netguard (a check on every dialled
 * address) need exactly that.
 */
import type * as dns from "node:dns"
import * as http from "node:http"
import * as https from "node:https"
import { Readable } from "node:stream"

export type Body = string | Uint8Array | undefined

/** A request body as bytes or text, read whole. */
export const bodyOf = async (init: RequestInit | undefined): Promise<Body> => {
  const b = init?.body
  if (b === undefined || b === null) return undefined
  if (typeof b === "string" || b instanceof Uint8Array) return b
  return new Uint8Array(await new Response(b).arrayBuffer())
}

/** node's lookup hook, in the shape every caller here implements. */
export type Lookup = (
  host: string,
  options: dns.LookupOneOptions | dns.LookupAllOptions | number,
  callback: (err: NodeJS.ErrnoException | null, address: string | Array<dns.LookupAddress>, family?: number) => void
) => void

export interface Agents {
  readonly http: http.Agent
  readonly https: https.Agent
}

/** Go's net.Dialer{Timeout: 30s} and http.DefaultTransport's TLSHandshakeTimeout. */
export const DIAL_TIMEOUT_MS = 30_000
export const TLS_HANDSHAKE_TIMEOUT_MS = 10_000
/** Go's net.Dialer{KeepAlive: 30s}: the TCP keepalive period of a connection. */
export const KEEPALIVE_MS = 30_000

export const makeAgents = (): Agents => ({
  http: new http.Agent({ keepAlive: true, keepAliveMsecs: KEEPALIVE_MS }),
  https: new https.Agent({ keepAlive: true, keepAliveMsecs: KEEPALIVE_MS })
})

/** A dial or TLS handshake that took too long, worded as Go's. */
const timeoutError = (message: string) => Object.assign(new Error(message), { code: "ETIMEDOUT", timeout: true })

export interface NodeRequest {
  readonly url: URL
  readonly method: string
  readonly headers: Headers
  readonly body: Body
  readonly signal?: AbortSignal | undefined
  readonly lookup?: Lookup | undefined
  readonly agents: Agents
  /** For tests; {@link DIAL_TIMEOUT_MS} and {@link TLS_HANDSHAKE_TIMEOUT_MS} by default. */
  readonly dialTimeoutMs?: number | undefined
  readonly tlsTimeoutMs?: number | undefined
}

/**
 * A Response with any three-digit status, as Go's client returns one: the constructor refuses a
 * status outside 200-599 (a server answering 600), so such a status is set on the instance instead.
 */
const withStatus = (res: Response, status: number): Response => {
  if (res.status === status) return res
  Object.defineProperty(res, "status", { value: status })
  Object.defineProperty(res, "ok", { value: false })
  return res
}

/** Sends one request; redirects are the caller's. */
export const nodeRequest = (r: NodeRequest) =>
  new Promise<Response>((resolve, reject) => {
    const outgoing: Record<string, string> = {}
    r.headers.forEach((v, k) => (outgoing[k] = v))
    const secure = r.url.protocol === "https:"
    const options: https.RequestOptions = {
      method: r.method,
      headers: outgoing,
      agent: secure ? r.agents.https : r.agents.http,
      // node types lookup as overloads; one implementation serves them all
      ...(r.lookup !== undefined ? { lookup: r.lookup as unknown as https.RequestOptions["lookup"] } : {}),
      ...(r.signal !== undefined ? { signal: r.signal } : {})
    }
    const req = (secure ? https : http).request(r.url, options, (res) => {
      const h = new Headers()
      const raw = res.rawHeaders
      for (let i = 0; i + 1 < raw.length; i += 2) h.append(raw[i] ?? "", raw[i + 1] ?? "")
      const status = res.statusCode ?? 0
      const nobody = r.method === "HEAD" || status === 204 || status === 304 || (status >= 100 && status < 200)
      if (nobody) res.resume()
      resolve(
        withStatus(
          new Response(nobody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), {
            status: status >= 200 && status <= 599 ? status : 200,
            statusText: res.statusMessage ?? "",
            headers: h
          }),
          status
        )
      )
    })
    // A new connection may take DIAL_TIMEOUT_MS to connect and then TLS_HANDSHAKE_TIMEOUT_MS to
    // secure, as Go's transport allows; a reused one is already both.
    let timer: ReturnType<typeof setTimeout> | undefined
    const disarm = () => {
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
    }
    const arm = (ms: number, message: string) => {
      disarm()
      timer = setTimeout(() => req.destroy(timeoutError(message)), ms)
    }
    req.on("socket", (socket) => {
      if (!socket.connecting) return
      const port = r.url.port !== "" ? r.url.port : secure ? "443" : "80"
      arm(r.dialTimeoutMs ?? DIAL_TIMEOUT_MS, `dial tcp ${r.url.hostname}:${port}: i/o timeout`)
      socket.once("connect", () => {
        if (secure) arm(r.tlsTimeoutMs ?? TLS_HANDSHAKE_TIMEOUT_MS, "net/http: TLS handshake timeout")
        else disarm()
      })
      if (secure) socket.once("secureConnect", disarm)
      socket.once("close", disarm)
    })
    req.on("error", (err) => {
      disarm()
      reject(err)
    })
    req.on("close", disarm)
    req.end(r.body)
  })

/** The parts of a fetch call a node request needs. */
export const requestParts = async (input: string | URL | Request, init?: RequestInit) => {
  const request = input instanceof Request ? input : undefined
  const url = new URL(request !== undefined ? request.url : input instanceof URL ? input.href : String(input))
  const method = (init?.method ?? request?.method ?? "GET").toUpperCase()
  const headers = new Headers(init?.headers ?? request?.headers)
  const body =
    init?.body !== undefined
      ? await bodyOf(init)
      : request !== undefined && request.body !== null
        ? new Uint8Array(await request.arrayBuffer())
        : undefined
  const signal = init?.signal ?? request?.signal ?? undefined
  return { url, method, headers, body, signal }
}
