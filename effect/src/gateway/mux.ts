// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Go 1.22's http.ServeMux, for the patterns the gateway registers (internal/gateway/routes.go): no
 * methods or hosts, literal segments, `{name}` (one non-empty segment), `{name...}` and a trailing
 * `/` (the rest of the path), `{$}` (the trailing slash itself). Matching walks a tree as Go's does:
 * at each segment a literal child first, then a single wildcard, then a multi wildcard. A path that
 * isn't clean, and a subtree root asked for without its slash, are redirected with 301, as Go's
 * mux redirects them.
 */
import { pathUnescapeBytes } from "../obs/goUrl.ts"
import { cleanPath as pathClean } from "../web/http.ts"

/** What the mux made of a request: the pattern it matched ("" for none), or a redirect. */
export type Match<H> =
  | { readonly _tag: "route"; readonly pattern: string; readonly handler: H }
  | { readonly _tag: "redirect"; readonly pattern: string; readonly location: string }
  | { readonly _tag: "none" }

interface Node<H> {
  readonly literal: Map<string, Node<H>>
  single?: Node<H>
  multi?: Node<H>
  pattern?: string
  handler?: H
  /** How many segments its pattern has (exactMatch). */
  segments: number
  /** The pattern ends in a multi wildcard (or a trailing slash). */
  isMulti: boolean
}

const node = <H>(): Node<H> => ({ literal: new Map(), segments: 0, isMulti: false })

const utf8 = new TextDecoder()

/** url.PathUnescape: the unescaped path, or undefined for a bad escape. Bytes that aren't UTF-8 become U+FFFD. */
export const pathUnescape = (s: string): string | undefined => {
  if (!s.includes("%")) return s
  const b = pathUnescapeBytes(s)
  return b === undefined ? undefined : utf8.decode(b)
}

/** url.PathUnescape, keeping a bad escape as it is (Go's mux would have refused the request first). */
const unescape = (s: string): string => pathUnescape(s) ?? s

/** Go's firstSegment: the first segment, unescaped, and the rest of the path. */
const firstSegment = (path: string): readonly [string, string] => {
  if (path === "/") return ["/", ""]
  const p = path.slice(1)
  const i = p.indexOf("/")
  const end = i < 0 ? p.length : i
  return [unescape(p.slice(0, end)), p.slice(end)]
}

/** net/http's cleanPath: path.Clean, rooted, keeping a trailing slash. */
export const cleanPath = (p: string): string => {
  if (p === "") return "/"
  if (!p.startsWith("/")) p = "/" + p
  let np = pathClean(p)
  if (p.endsWith("/") && np !== "/") np += "/"
  return np
}

/** The path segments a pattern is made of; a trailing "/" is an anonymous multi wildcard. */
const parse = (
  pattern: string
): Array<{ readonly kind: "literal" | "single" | "multi" | "end"; readonly text: string }> => {
  const out: Array<{ readonly kind: "literal" | "single" | "multi" | "end"; readonly text: string }> = []
  let rest = pattern
  while (rest.length > 0) {
    rest = rest.slice(1) // the slash
    const i = rest.indexOf("/")
    const seg = i < 0 ? rest : rest.slice(0, i)
    rest = i < 0 ? "" : rest.slice(i)
    if (seg === "") {
      // A trailing slash: the rest of the path.
      out.push({ kind: "multi", text: "" })
      break
    }
    if (seg === "{$}") out.push({ kind: "end", text: "/" })
    else if (seg.startsWith("{") && seg.endsWith("...}")) out.push({ kind: "multi", text: seg })
    else if (seg.startsWith("{") && seg.endsWith("}")) out.push({ kind: "single", text: seg })
    else out.push({ kind: "literal", text: seg })
  }
  return out
}

/** A ServeMux over handlers of type H. */
export class Mux<H> {
  private readonly root: Node<H> = node()
  readonly patterns: Array<string> = []

  handle(pattern: string, handler: H): void {
    const segs = parse(pattern)
    let n = this.root
    for (const s of segs) {
      if (s.kind === "literal" || s.kind === "end") {
        let c = n.literal.get(s.text)
        if (c === undefined) {
          c = node()
          n.literal.set(s.text, c)
        }
        n = c
      } else if (s.kind === "single") {
        n.single ??= node()
        n = n.single
      } else {
        n.multi ??= node()
        n = n.multi
      }
    }
    if (n.handler !== undefined) throw new Error(`pattern ${pattern} registered twice`)
    n.handler = handler
    n.pattern = pattern
    n.segments = segs.length
    n.isMulti = segs.length > 0 && segs[segs.length - 1]?.kind === "multi"
    this.patterns.push(pattern)
  }

  private matchPath(n: Node<H>, path: string): Node<H> | undefined {
    if (path === "") return n.handler === undefined ? undefined : n
    const [seg, rest] = firstSegment(path)
    const lit = n.literal.get(seg)
    if (lit !== undefined) {
      const m = this.matchPath(lit, rest)
      if (m !== undefined) return m
    }
    // A single wildcard matches a non-empty segment, never the trailing slash.
    if (n.single !== undefined && seg !== "/") {
      const m = this.matchPath(n.single, rest)
      if (m !== undefined) return m
    }
    if (n.multi !== undefined && n.multi.handler !== undefined) return n.multi
    return undefined
  }

  private find(path: string): Node<H> | undefined {
    return this.matchPath(this.root, path)
  }

  /** Go's exactMatch: the pattern matched the whole path, not only a prefix of it. */
  private static exact<H>(n: Node<H> | undefined, path: string): boolean {
    if (n === undefined) return false
    if (!n.isMulti) return true
    if (path.length > 0 && !path.endsWith("/")) return false
    return n.segments === path.split("/").length - 1
  }

  /**
   * What the mux does with a request for this escaped path (and raw query, without "?"): the route
   * it reaches, or where it is redirected.
   */
  match(escapedPath: string, rawQuery: string, method = "GET"): Match<H> {
    // A CONNECT's path is not cleaned; the trailing-slash redirect still applies to it.
    const path = method === "CONNECT" ? escapedPath : cleanPath(escapedPath)
    const q = rawQuery === "" ? "" : "?" + rawQuery
    let n = this.find(path)
    if (!Mux.exact(n, path) && !path.endsWith("/")) {
      const slashed = path + "/"
      const n2 = this.find(slashed)
      if (Mux.exact(n2, slashed)) return { _tag: "redirect", pattern: slashed, location: slashed + q }
    }
    if (path !== escapedPath) {
      return { _tag: "redirect", pattern: n?.pattern ?? "", location: path + q }
    }
    if (n === undefined || n.handler === undefined) return { _tag: "none" }
    return { _tag: "route", pattern: n.pattern ?? "", handler: n.handler }
  }
}

/** Go's htmlEscape of a URL in a redirect's body. */
const htmlEscape = (s: string): string =>
  s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&#34;" : "&#39;"
  )

/** http.RedirectHandler(location, 301)'s answer: its headers and body for this method. */
export const redirectAnswer = (
  method: string,
  location: string
): { readonly status: number; readonly headers: Record<string, string>; readonly body: string } => {
  const headers: Record<string, string> = { location }
  if (method === "GET" || method === "HEAD") headers["content-type"] = "text/html; charset=utf-8"
  return {
    status: 301,
    headers,
    body: method === "GET" ? `<a href="${htmlEscape(location)}">Moved Permanently</a>.\n\n` : ""
  }
}
