// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The HTTP pieces the browser layer reads and writes, as Go's net/http reads and writes them: header
 * lookup, cookies (Request.Cookies, Cookie.String), query strings (url.ParseQuery, Values.Encode,
 * QueryEscape), host:port splitting and IP parsing (net.SplitHostPort, net.ParseIP), and
 * html.EscapeString.
 *
 * A request is {@link AuthRequest}: what a handler reads, whichever server it came through. Answers are
 * web `Response`s, which `HttpServerResponse.fromWeb` serves.
 */
import { Effect } from "effect"
import { isLoopback, parseAddr, type Addr } from "../netguard/addr.ts"

/** Headers as web `Headers`, or a record with lowercase names as Effect's HttpServerRequest gives them. */
export type HeaderSource = Headers | Readonly<Record<string, string | undefined>>

/** Header.Get: the value, or "". */
export const header = (h: HeaderSource, name: string): string =>
  h instanceof Headers ? (h.get(name) ?? "") : (h[name.toLowerCase()] ?? "")

/** A request as the browser layer reads it. */
export interface AuthRequest {
  readonly method: string
  /** The request target: path and query, as Go's RequestURI ("/app/login?provider=x"). */
  readonly url: string
  /** The Host the request names (r.Host). */
  readonly host: string
  readonly headers: HeaderSource
  /** The peer, "ip:port" (r.RemoteAddr). */
  readonly remoteAddr?: string | undefined
  /** The listener the request arrived on (http.LocalAddrContextKey). */
  readonly localAddr?: { readonly address: string; readonly port: number } | undefined
  readonly body?: string | Uint8Array | ReadableStream<Uint8Array> | undefined
}

/** The query of a request target. */
export const queryOf = (target: string): Map<string, Array<string>> => {
  const q = target.indexOf("?")
  if (q < 0) return new Map()
  const hash = target.indexOf("#", q)
  return parseQuery(hash < 0 ? target.slice(q + 1) : target.slice(q + 1, hash)).values
}

/** Values.Get: the first value, or "". */
export const queryGet = (q: Map<string, Array<string>>, key: string): string => q.get(key)?.[0] ?? ""

const isHex = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)

/** url.QueryUnescape: undefined for a bad escape. */
export const queryUnescape = (s: string): string | undefined => {
  const bytes = new TextEncoder().encode(s)
  const out: Array<number> = []
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] ?? 0
    if (b === 0x25) {
      const h1 = bytes[i + 1]
      const h2 = bytes[i + 2]
      if (h1 === undefined || h2 === undefined || !isHex(h1) || !isHex(h2)) return undefined
      out.push(parseInt(String.fromCharCode(h1, h2), 16))
      i += 2
    } else if (b === 0x2b) {
      out.push(0x20)
    } else {
      out.push(b)
    }
  }
  return new TextDecoder().decode(Uint8Array.from(out))
}

/** url.ParseQuery: the values, and whether anything was refused (Go's err). */
export const parseQuery = (query: string): { readonly values: Map<string, Array<string>>; readonly ok: boolean } => {
  const values = new Map<string, Array<string>>()
  let ok = true
  for (const part of query.split("&")) {
    if (part.includes(";")) {
      ok = false
      continue
    }
    if (part === "") continue
    const eq = part.indexOf("=")
    const k = queryUnescape(eq < 0 ? part : part.slice(0, eq))
    const v = queryUnescape(eq < 0 ? "" : part.slice(eq + 1))
    if (k === undefined || v === undefined) {
      ok = false
      continue
    }
    const list = values.get(k)
    if (list === undefined) values.set(k, [v])
    else list.push(v)
  }
  return { values, ok }
}

/** url.QueryEscape. */
export const queryEscape = (s: string): string => {
  let out = ""
  for (const b of new TextEncoder().encode(s)) {
    const c = String.fromCharCode(b)
    if (/[A-Za-z0-9\-_.~]/.test(c)) out += c
    else if (b === 0x20) out += "+"
    else out += "%" + b.toString(16).toUpperCase().padStart(2, "0")
  }
  return out
}

/** Values.Encode: sorted by key. */
export const encodeQuery = (values: ReadonlyMap<string, ReadonlyArray<string>>): string =>
  [...values.keys()]
    .sort()
    .flatMap((k) => (values.get(k) ?? []).map((v) => `${queryEscape(k)}=${queryEscape(v)}`))
    .join("&")

/** html.EscapeString. */
export const htmlEscape = (s: string): string =>
  s.replace(/[&'<>"]/g, (c) => ({ "&": "&amp;", "'": "&#39;", "<": "&lt;", ">": "&gt;", '"': "&#34;" })[c] ?? c)

/** The length of s in bytes, as Go's len. */
export const byteLen = (s: string): number => Buffer.byteLength(s, "utf8")

// --- cookies ----------------------------------------------------------------------------

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

const cookieValue = (raw: string): string | undefined => {
  let v = raw
  if (v.length > 1 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1)
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i)
    if (c < 0x20 || c >= 0x7f || c === 0x22 || c === 0x3b || c === 0x5c) return undefined
  }
  return v
}

/** Request.Cookies, as name and value. */
export const cookies = (r: AuthRequest): Array<{ readonly name: string; readonly value: string }> => {
  const out: Array<{ name: string; value: string }> = []
  const line = header(r.headers, "Cookie")
  if (line === "") return out
  for (const raw of line.split(";")) {
    const part = raw.trim()
    if (part === "") continue
    const eq = part.indexOf("=")
    const name = eq < 0 ? part : part.slice(0, eq)
    if (!TOKEN.test(name)) continue
    const value = cookieValue(eq < 0 ? "" : part.slice(eq + 1))
    if (value === undefined) continue
    out.push({ name, value })
  }
  return out
}

/** A Set-Cookie, as Go's http.Cookie. maxAge < 0 deletes it (Max-Age=0); 0 leaves Max-Age out. */
export interface SetCookie {
  readonly name: string
  readonly value: string
  readonly path: string
  readonly maxAge: number
  readonly httpOnly: boolean
  readonly secure: boolean
  readonly sameSite: "Lax" | "Strict" | undefined
}

/** Cookie.String. */
export const formatCookie = (c: SetCookie): string => {
  const value = /[ ,]/.test(c.value) ? `"${c.value}"` : c.value
  let s = `${c.name}=${value}`
  if (c.path !== "") s += `; Path=${c.path}`
  if (c.maxAge > 0) s += `; Max-Age=${c.maxAge}`
  else if (c.maxAge < 0) s += "; Max-Age=0"
  if (c.httpOnly) s += "; HttpOnly"
  if (c.secure) s += "; Secure"
  if (c.sameSite !== undefined) s += `; SameSite=${c.sameSite}`
  return s
}

/** A response's Set-Cookie headers, read back as the name, value and Max-Age (tests and callers). */
export const responseCookies = (
  resp: Response
): Array<{
  readonly name: string
  readonly value: string
  readonly maxAge: number | undefined
  readonly raw: string
}> =>
  resp.headers.getSetCookie().map((raw) => {
    const [first = "", ...attrs] = raw.split(";").map((s) => s.trim())
    const eq = first.indexOf("=")
    const age = attrs.find((a) => a.toLowerCase().startsWith("max-age="))
    return {
      name: first.slice(0, eq),
      value: first.slice(eq + 1),
      maxAge: age === undefined ? undefined : Number(age.slice(8)),
      raw
    }
  })

// --- addresses ---------------------------------------------------------------------------

/** net.SplitHostPort, or undefined where Go errors. */
export const splitHostPort = (hostport: string): { readonly host: string; readonly port: string } | undefined => {
  const i = hostport.lastIndexOf(":")
  if (i < 0) return undefined
  if (hostport.startsWith("[")) {
    const end = hostport.indexOf("]")
    if (end < 0) return undefined
    if (end + 1 === hostport.length || end + 1 !== i) return undefined
    const host = hostport.slice(1, end)
    if (host.includes("[") || host.includes("]")) return undefined
    const port = hostport.slice(i + 1)
    return port.includes("[") || port.includes("]") ? undefined : { host, port }
  }
  const host = hostport.slice(0, i)
  if (host.includes(":") || host.includes("[") || host.includes("]")) return undefined
  const port = hostport.slice(i + 1)
  if (port.includes("[") || port.includes("]")) return undefined
  return { host, port }
}

/** net.JoinHostPort. */
export const joinHostPort = (host: string, port: string): string =>
  host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`

/** net.ParseIP: no zone. */
export const parseIP = (s: string): Addr | undefined => (s.includes("%") ? undefined : parseAddr(s))

/** net.IP.IsLoopback for a textual address; false for anything that isn't one. */
export const ipIsLoopback = (s: string): boolean => {
  const ip = parseIP(s)
  return ip !== undefined && isLoopback(ip)
}

/** net.IP.IsUnspecified. */
export const ipIsUnspecified = (ip: Addr): boolean => {
  if (ip.every((b) => b === 0)) return true
  return (
    ip.length === 16 &&
    ip.subarray(0, 10).every((b) => b === 0) &&
    ip[10] === 0xff &&
    ip[11] === 0xff &&
    ip.subarray(12).every((b) => b === 0)
  )
}

// --- bodies -----------------------------------------------------------------------------

/** Up to max+1 bytes of a request body: enough to tell that it is longer than max. */
export const readBody = (r: AuthRequest, max: number): Effect.Effect<Uint8Array | undefined> => {
  const body = r.body
  if (body === undefined) return Effect.succeed(new Uint8Array())
  if (typeof body === "string") return Effect.succeed(new TextEncoder().encode(body).subarray(0, max + 1))
  if (body instanceof Uint8Array) return Effect.succeed(body.subarray(0, max + 1))
  return Effect.tryPromise(async () => {
    const reader = body.getReader()
    const chunks: Array<Uint8Array> = []
    let size = 0
    try {
      while (size <= max) {
        const { value, done } = await reader.read()
        if (done) break
        chunks.push(value)
        size += value.length
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
    return Buffer.concat(chunks).subarray(0, max + 1)
  }).pipe(Effect.orElseSucceed(() => undefined))
}

/** One code point's case mapping, or the code point itself where JS's mapping gives more than one. */
const single = (ch: string, lower: boolean): string => {
  const m = lower ? ch.toLowerCase() : ch.toUpperCase()
  return [...m].length === 1 ? m : ch
}

/**
 * strings.ToLower: each code point by its simple lowercase mapping. JS toLowerCase uses the full
 * mapping (U+0130 becomes two code points) and lowers a final capital sigma to U+03C2; Go does neither.
 */
export const goToLower = (s: string): string => {
  if (/^[\x00-\x7f]*$/.test(s)) return s.toLowerCase()
  let out = ""
  // U+0130's simple lowercase is "i".
  for (const ch of s) out += ch === "İ" ? "i" : single(ch, true)
  return out
}

/**
 * strings.EqualFold: equal under simple case folding, code point by code point. Folding keeps U+0130
 * apart from "i", so it gets no special case here.
 */
export const goEqualFold = (a: string, b: string): boolean => {
  const x = [...a]
  const y = [...b]
  if (x.length !== y.length) return false
  return x.every((c, i) => {
    const d = y[i] ?? ""
    return c === d || single(c, true) === single(d, true) || single(c, false) === single(d, false)
  })
}
