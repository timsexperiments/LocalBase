// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * CSRF defence for state-changing posts: the token is an HMAC of a session cookie under a key kept in
 * the data directory, and the post must be an htmx request from this origin.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Req, Res } from "./http.ts"

export const CSRF_COOKIE = "lb_csrf"
export const CSRF_HEADER = "X-Csrf-Token"

/** The stored key, made on first use; a key for this process alone when it can't be stored. */
const loadKey = (rootDir: string): Uint8Array => {
  const fresh = new Uint8Array(randomBytes(32))
  if (rootDir === "") return fresh
  const path = join(rootDir, "runtime", "ui-csrf.key")
  try {
    const stored = readFileSync(path)
    if (stored.length === 32) return new Uint8Array(stored)
  } catch {
    // No key yet.
  }
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, fresh, { mode: 0o600 })
    chmodSync(path, 0o600)
  } catch {
    // Tokens then last as long as this process.
  }
  return fresh
}

export class Csrf {
  private key: Uint8Array | undefined
  constructor(private readonly rootDir: string) {}

  tokenFor(session: string): string {
    this.key ??= loadKey(this.rootDir)
    return createHmac("sha256", this.key).update(session).digest("hex")
  }

  /** The page's token, starting a session cookie if needed. */
  token(r: Req, w: Res): string {
    const current = r.cookie(CSRF_COOKIE)
    if (current !== undefined && current.length >= 32) return this.tokenFor(current)
    const session = randomBytes(32).toString("base64url")
    const secure = r.tls || r.header("X-Forwarded-Proto") === "https"
    w.headers.append(
      "Set-Cookie",
      `${CSRF_COOKIE}=${session}; Path=/app; HttpOnly; ${secure ? "Secure; " : ""}SameSite=Strict`
    )
    r.added.set(CSRF_COOKIE, session)
    return this.tokenFor(session)
  }

  valid(r: Req): boolean {
    const session = r.cookie(CSRF_COOKIE)
    if (session === undefined || session.length < 32) return false
    const sent = Buffer.from(r.header(CSRF_HEADER))
    const want = Buffer.from(this.tokenFor(session))
    return sent.length === want.length && timingSafeEqual(sent, want)
  }
}

/** An htmx request from this origin that carries the UI header. */
export const sameOriginUI = (r: Req): boolean => {
  const site = r.header("Sec-Fetch-Site")
  const origin = r.header("Origin")
  const sameOrigin = origin === "" || URL.parse(origin)?.host === r.host
  return (
    r.header("X-Localbase-Ui") === "1" &&
    r.header("HX-Request") === "true" &&
    sameOrigin &&
    (site === "" || site === "same-origin")
  )
}
