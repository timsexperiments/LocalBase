// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What the browser layer answers with (internal/auth/browser.go's responses, pages.go, csrf.go's form
 * rule): no-store redirects, the UI access failure, the sign-in pages, and its cookies.
 */
import { Effect } from "effect"
import {
  type AuthRequest,
  cookies,
  formatCookie,
  header,
  htmlEscape,
  parseQuery,
  readBody,
  type SetCookie
} from "./web.ts"

const COOKIE_VALUE = /^[A-Za-z0-9_-]{32,128}$/

/** The request's one cookie with this name, if it is a well-formed value; "" otherwise. */
export const cookie = (r: AuthRequest, name: string): string => {
  const found = cookies(r).filter((c) => c.name === name)
  const only = found[0]
  if (found.length !== 1 || only === undefined || !COOKIE_VALUE.test(only.value)) return ""
  return only.value
}

/** Path=/, HttpOnly, Secure, SameSite=Lax. */
export const secureCookie = (name: string, value: string, maxAge: number): SetCookie => ({
  name,
  value,
  path: "/",
  maxAge,
  httpOnly: true,
  secure: true,
  sameSite: "Lax"
})

export const clearCookie = (name: string): SetCookie => ({ ...secureCookie(name, "", 0), maxAge: -1 })

/** The browser layer's no-store 303. */
export const redirect = (location: string, ...set: ReadonlyArray<SetCookie>): Response => {
  const headers = new Headers()
  for (const c of set) headers.append("Set-Cookie", formatCookie(c))
  headers.set("Location", location)
  headers.set("Cache-Control", "no-store")
  headers.set("Referrer-Policy", "no-referrer")
  return new Response(null, { status: 303, headers })
}

/** The TS UI access failure body. */
export const deny = (status: number, extra: Readonly<Record<string, string>> = {}): Response =>
  new Response(`{"error":{"message":"UI access denied.","type":"authentication_error","code":"ui_access_denied"}}`, {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra }
  })

/** http.Error: plain text, with a newline. */
export const httpError = (message: string, status: number, extra: Readonly<Record<string, string>> = {}): Response =>
  new Response(message + "\n", {
    status,
    headers: { ...extra, "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" }
  })

/** What a sign-in page links when its Browser has no stylesheet. */
export const DEFAULT_STYLESHEET = "/app/assets/app.css"

/** The head of a sign-in page, linking the stylesheet. */
export const pageOpen = (stylesheet: string): string =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in to LocalBase</title><link rel="stylesheet" href="${htmlEscape(
    stylesheet === "" ? DEFAULT_STYLESHEET : stylesheet
  )}"><main class="welcome signin"><span aria-hidden="true" class="welcome-mark"><svg viewBox="0 0 24 24" class="mark"><path fill="currentColor" d="M3 22V11a9 9 0 0 1 18 0v11Z"/><path class="mark-light" d="M6.6 22V11a5.4 5.4 0 0 1 10.8 0v11Z"/></svg></span>`

/** A sign-in page. */
export const pageAt = (
  stylesheet: string,
  status: number,
  body: string,
  csp: string,
  referrer: string,
  ...set: ReadonlyArray<SetCookie>
): Response => {
  const headers = new Headers()
  for (const c of set) headers.append("Set-Cookie", formatCookie(c))
  headers.set("Cache-Control", "no-store")
  headers.set("Content-Security-Policy", csp)
  headers.set("Content-Type", "text/html; charset=utf-8")
  headers.set("Referrer-Policy", referrer)
  headers.set("X-Content-Type-Options", "nosniff")
  return new Response(pageOpen(stylesheet) + body + "</main></html>", { status, headers })
}

export const FORM_CSP =
  "default-src 'none'; style-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

/**
 * Tells someone with no permissions so, and whoever runs this LocalBase the one thing to do about it,
 * with the command for how far it has been set up.
 */
export const noAccessPage = (email: string, issuer: string, hasPolicy: boolean): string => {
  let account = "that account"
  let address = "&lt;your address&gt;"
  if (email !== "") {
    account = htmlEscape(email)
    address = account
  }
  let command = "local-base access policy starter --email " + address
  let then = "If this LocalBase is yours, run this on its computer, then sign in again:"
  if (hasPolicy) {
    command = "local-base access users invite --email " + address + " --roles &lt;role&gt;"
    then = "Whoever runs this LocalBase can give it access, by running this on its computer:"
  }
  if (issuer !== "") command += " --issuer " + htmlEscape(issuer)
  return (
    "<h1>This account has no access here</h1><p>You signed in as " +
    account +
    ", but this LocalBase gives it nothing, so you were not signed in.</p><p>" +
    then +
    "</p><pre>" +
    command +
    "</pre>"
  )
}

/** A form post from origin: the exact Origin, a same-origin fetch, and a form body. */
export const formOK = (r: AuthRequest, origin: string): boolean => {
  const site = header(r.headers, "Sec-Fetch-Site")
  return (
    header(r.headers, "Origin") === origin &&
    (site === "" || site === "same-origin") &&
    header(r.headers, "Content-Type").toLowerCase().startsWith("application/x-www-form-urlencoded")
  )
}

/** A form body of at most max bytes with exactly one field, given once: its value, or undefined. */
export const readForm = (r: AuthRequest, max: number, field: string): Effect.Effect<string | undefined> =>
  Effect.map(readBody(r, max), (body) => {
    if (body === undefined || body.length > max) return undefined
    const { values, ok } = parseQuery(new TextDecoder().decode(body))
    const v = values.get(field)
    if (!ok || values.size !== 1 || v === undefined || v.length !== 1) return undefined
    return v[0]
  })
