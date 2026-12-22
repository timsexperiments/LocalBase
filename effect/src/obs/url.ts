// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The parts of Go's net/url that OTLP endpoint checks depend on: url.Parse (absolute URLs and
 * opaque ones), PathUnescape, and String for a URL without user, query or fragment. WHATWG's URL
 * accepts and rewrites more (spaces, backslashes, IDNA, dot segments), so an endpoint is judged as
 * the Go build judges it.
 */

export interface ParsedUrl {
  readonly scheme: string
  readonly opaque: string
  readonly hasUser: boolean
  readonly host: string
  /** Unescaped, as Go's URL.Path. */
  readonly path: string
  /** The path as written (still escaped), from which Go takes URL.RawPath. */
  readonly rawPath: string
  /** Go's URL.OmitHost: a scheme followed by a single slash (`https:/x`). */
  readonly omitHost: boolean
  readonly rawQuery: string
  readonly forceQuery: boolean
  readonly fragment: string
}

type Mode = "path" | "host" | "zone" | "userinfo" | "query" | "fragment"

const isHex = (c: string) => /^[0-9a-fA-F]$/.test(c)

/** shouldEscape for the modes unescape checks against. */
const shouldEscape = (c: string, mode: Mode): boolean => {
  if (/^[A-Za-z0-9]$/.test(c)) return false
  if ((mode === "host" || mode === "zone") && "!$&'()*+,;=:[]<>\"".includes(c)) return false
  if ("-_.~".includes(c)) return false
  if ("$&+,/:;=?@".includes(c)) {
    switch (mode) {
      case "path":
        return c === "?"
      case "userinfo":
        return c === "@" || c === "/" || c === "?" || c === ":"
      case "query":
        return true
      case "fragment":
        return false
      default:
        return false
    }
  }
  if (mode === "fragment" && "!()*".includes(c)) return false
  return true
}

/** Go's unescape: the bytes, or undefined for a bad escape or a character a host can't hold. */
const unescapeBytes = (s: string, mode: Mode): Uint8Array | undefined => {
  const out: Array<number> = []
  const bytes = new TextEncoder().encode(s)
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i] ?? 0
    if (b === 0x25) {
      const h1 = String.fromCharCode(bytes[i + 1] ?? 0)
      const h2 = String.fromCharCode(bytes[i + 2] ?? 0)
      if (i + 2 >= bytes.length || !isHex(h1) || !isHex(h2)) return undefined
      const v = parseInt(h1 + h2, 16)
      // A host may only escape non-ASCII bytes (and, in a zone, any).
      if (mode === "host" && v < 0x80 && h1 + h2 !== "25") return undefined
      out.push(v)
      i += 3
      continue
    }
    if ((mode === "host" || mode === "zone") && b < 0x80 && shouldEscape(String.fromCharCode(b), mode)) {
      return undefined
    }
    out.push(b)
    i++
  }
  return Uint8Array.from(out)
}

const decoder = new TextDecoder()

const unescape = (s: string, mode: Mode): string | undefined => {
  const b = unescapeBytes(s, mode)
  return b === undefined ? undefined : decoder.decode(b)
}

/** url.PathUnescape: the decoded bytes, or undefined for a bad escape. */
export const pathUnescapeBytes = (s: string): Uint8Array | undefined => unescapeBytes(s, "path")

const hasCtl = (s: string) => /[\x00-\x1f\x7f]/.test(s)

const parseHost = (host: string): string | undefined => {
  if (host.startsWith("[")) {
    const i = host.lastIndexOf("]")
    if (i < 0) return undefined
    const colonPort = host.slice(i + 1)
    if (!/^(?::\d*)?$/.test(colonPort)) return undefined
    const zone = host.slice(0, i).indexOf("%25")
    if (zone >= 0) {
      const h1 = unescape(host.slice(0, zone), "host")
      const h2 = unescape(host.slice(zone, i), "zone")
      const h3 = unescape(host.slice(i), "host")
      return h1 === undefined || h2 === undefined || h3 === undefined ? undefined : h1 + h2 + h3
    }
  } else {
    const i = host.lastIndexOf(":")
    if (i >= 0 && !/^:\d*$/.test(host.slice(i))) return undefined
  }
  return unescape(host, "host")
}

const validUserinfo = (s: string) => /^[A-Za-z0-9\-._:~!$&'()*+,;=%@]*$/.test(s)

/** url.Parse, or undefined where Go returns an error. */
export const parse = (raw: string): ParsedUrl | undefined => {
  const hash = raw.indexOf("#")
  const u = hash < 0 ? raw : raw.slice(0, hash)
  const fragRaw = hash < 0 ? "" : raw.slice(hash + 1)
  if (hasCtl(u)) return undefined
  const fragment = unescape(fragRaw, "fragment")
  if (fragment === undefined) return undefined
  let scheme = ""
  let rest = u
  for (let i = 0; i < u.length; i++) {
    const c = u[i] ?? ""
    if (/[A-Za-z]/.test(c)) continue
    if (/[0-9+.-]/.test(c)) {
      if (i === 0) break
      continue
    }
    if (c === ":") {
      if (i === 0) return undefined // missing protocol scheme
      scheme = u.slice(0, i).toLowerCase()
      rest = u.slice(i + 1)
    }
    break
  }
  let rawQuery = ""
  let forceQuery = false
  if (rest.endsWith("?") && rest.split("?").length === 2) {
    forceQuery = true
    rest = rest.slice(0, -1)
  } else {
    const q = rest.indexOf("?")
    if (q >= 0) {
      rawQuery = rest.slice(q + 1)
      rest = rest.slice(0, q)
    }
  }
  const base = { scheme, rawQuery, forceQuery, fragment }
  if (!rest.startsWith("/")) {
    if (scheme !== "")
      return { ...base, opaque: rest, hasUser: false, host: "", path: "", rawPath: "", omitHost: false }
    const colon = rest.indexOf(":")
    const slash = rest.indexOf("/")
    if (colon >= 0 && (slash < 0 || colon < slash)) return undefined // first path segment has a colon
  }
  let hasUser = false
  let host = ""
  const omitHost = scheme !== "" && rest.startsWith("/") && !rest.startsWith("//")
  if ((scheme !== "" || !rest.startsWith("///")) && rest.startsWith("//")) {
    const after = rest.slice(2)
    const slash = after.indexOf("/")
    const authority = slash < 0 ? after : after.slice(0, slash)
    rest = slash < 0 ? "" : after.slice(slash)
    const at = authority.lastIndexOf("@")
    let h: string | undefined
    if (at < 0) {
      h = parseHost(authority)
    } else {
      h = parseHost(authority.slice(at + 1))
      const userinfo = authority.slice(0, at)
      if (!validUserinfo(userinfo)) return undefined
      // Go unescapes the user name and password, so a bad escape (%zz) fails the parse.
      const colon = userinfo.indexOf(":")
      const parts = colon < 0 ? [userinfo] : [userinfo.slice(0, colon), userinfo.slice(colon + 1)]
      if (parts.some((p) => unescape(p, "userinfo") === undefined)) return undefined
      hasUser = true
    }
    if (h === undefined) return undefined
    host = h
  }
  const path = unescape(rest, "path")
  if (path === undefined) return undefined
  return { ...base, opaque: "", hasUser, host, path, rawPath: rest, omitHost }
}

/** URL.Port: what follows the host's last colon, when that is digits. */
export const port = (u: ParsedUrl): string => {
  const i = u.host.lastIndexOf(":")
  if (i < 0 || u.host.indexOf("]", i) >= 0) return ""
  const p = u.host.slice(i + 1)
  return /^\d*$/.test(p) ? p : ""
}

const escapePath = (s: string): string => {
  let out = ""
  for (const b of new TextEncoder().encode(s)) {
    const c = String.fromCharCode(b)
    out += b >= 0x80 || shouldEscape(c, "path") ? "%" + b.toString(16).toUpperCase().padStart(2, "0") : c
  }
  return out
}

/** The host as a WHATWG URL serializes it: lowercase, without the scheme's default port. */
export const whatwgHost = (u: ParsedUrl): string => {
  let host = u.host.toLowerCase()
  const p = port(u)
  if ((u.scheme === "http" && p === "80") || (u.scheme === "https" && p === "443")) {
    host = host.slice(0, host.length - (p.length + 1))
  }
  return host
}

/**
 * URL.String for a URL with no user, query or fragment, given its host and path. An opaque URL
 * (`http:foo`) is written as its opaque part, whatever the path: Go ignores the path then.
 */
export const toStringWithHost = (u: ParsedUrl, host: string, path: string): string => {
  if (u.opaque !== "") return u.scheme + ":" + u.opaque
  let out = u.scheme + "://" + host
  const p = escapePath(path)
  if (p !== "" && !p.startsWith("/")) out += "/"
  return out + p
}

const escapeBytes = (bytes: Uint8Array, mode: Mode): string => {
  let out = ""
  for (const b of bytes) {
    const c = String.fromCharCode(b)
    out += b >= 0x80 || shouldEscape(c, mode) ? "%" + b.toString(16).toUpperCase().padStart(2, "0") : c
  }
  return out
}

/** validEncoded for a path: RFC 3986's pchar plus `[]` and `%`, by Go's rules. */
const validEncodedPath = (s: string): boolean => {
  for (const b of new TextEncoder().encode(s)) {
    const c = String.fromCharCode(b)
    if ("!$&'()*+,;=:@[]%".includes(c)) continue
    if (b >= 0x80 || shouldEscape(c, "path")) return false
  }
  return true
}

/** URL.EscapedPath: the path as written when that is a valid encoding of it, else Go's escaping. */
const escapedPath = (u: ParsedUrl): string => {
  if (u.rawPath !== "" && validEncodedPath(u.rawPath)) return u.rawPath
  if (u.path === "*") return "*"
  return escapeBytes(pathUnescapeBytes(u.rawPath) ?? new TextEncoder().encode(u.path), "path")
}

/**
 * URL.String for a parsed URL whose user info and fragment are dropped and whose query is
 * rawQuery (with ForceQuery's lone `?` kept).
 */
export const toStringWithoutUser = (u: ParsedUrl, rawQuery: string): string => {
  let out = ""
  if (u.scheme !== "") out += u.scheme + ":"
  if (u.opaque !== "") {
    out += u.opaque
  } else {
    if (u.scheme !== "" || u.host !== "") {
      if (!(u.omitHost && u.host === "")) {
        if (u.host !== "" || u.path !== "") out += "//"
        if (u.host !== "") out += escapeBytes(new TextEncoder().encode(u.host), "host")
      }
    }
    const path = escapedPath(u)
    if (path !== "" && !path.startsWith("/") && u.host !== "") out += "/"
    if (out === "" && (path.split("/")[0] ?? "").includes(":")) out += "./"
    out += path
  }
  if (u.forceQuery || rawQuery !== "") out += "?" + rawQuery
  return out
}
