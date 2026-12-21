// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The paths the browser layer owns, and what a forwarded request keeps of its query (browser.go). */
import { MAGIC_CALLBACK_PATH, MAGIC_REQUEST_PATH, OIDC_CALLBACK_PATH } from "../../auth/browser.ts"
import { LOCAL_ONCE_PATH } from "../../auth/local.ts"
import { encodeQuery, parseQuery } from "../../auth/web.ts"

const isHex = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)

/**
 * The path of a request target, without its query, unescaped as Go's URL.Path is. (Go's server refuses
 * a target with a bad escape before any handler sees it; one is left as it is here.)
 */
export const pathOf = (target: string): string => {
  const q = target.search(/[?#]/)
  const raw = q < 0 ? target : target.slice(0, q)
  if (!raw.includes("%")) return raw
  const bytes = Buffer.from(raw, "utf8")
  const out: Array<number> = []
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] ?? 0
    const h1 = bytes[i + 1]
    const h2 = bytes[i + 2]
    if (b === 0x25 && h1 !== undefined && h2 !== undefined && isHex(h1) && isHex(h2)) {
      out.push(parseInt(String.fromCharCode(h1, h2), 16))
      i += 2
    } else out.push(b)
  }
  return Buffer.from(out).toString("utf8")
}

/** A path as a request target again: the characters that would end it, or be read as an escape, escaped. */
export const escapePath = (p: string): string =>
  p.replace(/[%?#]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())

/** The raw query of a request target. */
export const rawQueryOf = (target: string): string => {
  const q = target.indexOf("?")
  if (q < 0) return ""
  const hash = target.indexOf("#", q)
  return hash < 0 ? target.slice(q + 1) : target.slice(q + 1, hash)
}

/** The paths the browser layer owns. */
export const isUIAccessPath = (p: string): boolean => {
  switch (p) {
    case "/app/login":
    case LOCAL_ONCE_PATH:
    case OIDC_CALLBACK_PATH:
    case "/github/callback":
    case MAGIC_CALLBACK_PATH:
    case MAGIC_REQUEST_PATH:
    case "/app/logout":
    case "/app/session":
    case "/app/api":
      return true
  }
  return p.startsWith("/app/api/")
}

/** A run's event stream path (/_localbase/runs/{id}/events). */
export const isRunEvents = (target: string): boolean => {
  if (!target.startsWith("/_localbase/runs/")) return false
  const rest = target.slice("/_localbase/runs/".length)
  const slash = rest.indexOf("/")
  const id = slash < 0 ? rest : rest.slice(0, slash)
  const action = slash < 0 ? "" : rest.slice(slash + 1)
  return id !== "" && !rest.startsWith("v1/") && action === "events"
}

const USAGE_QUERY = ["range", "from", "to", "scope", "group", "principal", "model", "route"]

/**
 * The query parameters a route reads: `after` on a run's event stream, `wait` on a model unload,
 * `assumeInstalled` on an admission preview, and usage's filters. Forwarding drops every other
 * query. rawQuery is the browser's request's query.
 */
export const forwardedQuery = (target: string, rawQuery: string): string => {
  const q = parseQuery(rawQuery).values
  if (target === "/_localbase/usage") {
    const kept = new Map<string, Array<string>>()
    for (const name of USAGE_QUERY) {
      const v = q.get(name)
      if (v !== undefined) kept.set(name, v)
    }
    return encodeQuery(kept)
  }
  let key = ""
  if (isRunEvents(target)) key = "after"
  else if (target.startsWith("/_localbase/models/") && target.endsWith("/unload")) key = "wait"
  else if (target.startsWith("/_localbase/models/") && target.endsWith("/admission")) key = "assumeInstalled"
  const v = q.get(key)?.[0] ?? ""
  return key !== "" && v !== "" ? encodeQuery(new Map([[key, [v]]])) : ""
}
