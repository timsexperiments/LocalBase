// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The browser tests' fixtures (internal/auth/browser_test.go's): an in-process OpenID provider, reached
 * through the Browser's fetch rather than a TLS server, and requests as the browser layer reads them.
 */
import { expect } from "bun:test"
import { Effect } from "effect"
import * as crypto from "node:crypto"
import type { BrowserAccess, Registration } from "../../src/auth/access.ts"
import { Browser, LOGIN_STATE_COOKIE, OIDC_CALLBACK_PATH, s256 } from "../../src/auth/browser.ts"
import type { Store } from "../../src/store/handle.ts"
import { type AuthRequest, encodeQuery, parseQuery, responseCookies } from "../../src/auth/web.ts"
import { run, tempDir } from "../store/helpers.ts"
import { quiet, TEST_ORIGIN } from "./helpers.ts"

const enc = (b: Uint8Array | string) => Buffer.from(b).toString("base64url")

let next = 0

/** An OpenID provider that signs ID tokens with an RSA key and checks PKCE. */
export class FakeIdP {
  readonly url = `https://idp${++next}.example`
  readonly key = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
  challenge = ""
  nonce = ""
  /** Overrides; undefined deletes the claim. */
  claims: Record<string, unknown> = {}
  /** Replaces the signed token (a forged or corrupted one). */
  tamper: ((token: string, claims: Record<string, unknown>) => string) | undefined = undefined
  /** Replaces the discovery document. */
  discovery: (() => Response) | undefined = undefined
  /** What each path was asked. */
  readonly asked = new Map<string, number>()

  sign(claims: Record<string, unknown>): string {
    const signed = enc(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" })) + "." + enc(JSON.stringify(claims))
    return signed + "." + enc(crypto.sign("sha256", Buffer.from(signed), this.key.privateKey))
  }

  readonly fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(input)
    if (u.origin !== this.url) throw new Error("connection refused")
    this.asked.set(u.pathname, (this.asked.get(u.pathname) ?? 0) + 1)
    switch (u.pathname) {
      case "/.well-known/openid-configuration":
        if (this.discovery !== undefined) return this.discovery()
        return Response.json({
          issuer: this.url,
          authorization_endpoint: this.url + "/authorize",
          token_endpoint: this.url + "/token",
          jwks_uri: this.url + "/jwks",
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          id_token_signing_alg_values_supported: ["RS256"],
          token_endpoint_auth_methods_supported: ["client_secret_basic"]
        })
      case "/jwks": {
        const jwk = this.key.publicKey.export({ format: "jwk" })
        return Response.json({ keys: [{ ...jwk, kid: "k1", alg: "RS256", use: "sig" }] })
      }
      case "/token": {
        const form = parseQuery(typeof init?.body === "string" ? init.body : "").values
        const field = (k: string) => form.get(k)?.[0] ?? ""
        const auth = new Headers(init?.headers).get("Authorization") ?? ""
        const basic = Buffer.from(auth.replace(/^Basic /, ""), "base64").toString()
        if (
          basic !== "cid:shh" ||
          field("code") !== "good-code" ||
          s256(field("code_verifier")) !== this.challenge ||
          field("redirect_uri") !== TEST_ORIGIN + OIDC_CALLBACK_PATH
        )
          return new Response(null, { status: 400 })
        const now = Math.floor(Date.now() / 1000)
        const claims: Record<string, unknown> = {
          iss: this.url,
          aud: "cid",
          sub: "user-1",
          nonce: this.nonce,
          email: "Owner@Example.com",
          email_verified: true,
          iat: now,
          exp: now + 3600
        }
        for (const [k, v] of Object.entries(this.claims)) {
          if (v === undefined) delete claims[k]
          else claims[k] = v
        }
        let token = this.sign(claims)
        if (this.tamper !== undefined) token = this.tamper(token, claims)
        return Response.json({ id_token: token })
      }
    }
    return new Response(null, { status: 404 })
  }

  /** A registration for this provider. */
  registration(id = "idp"): Registration {
    return {
      kind: "oidc",
      id,
      name: "IdP",
      issuer: this.url,
      clientId: "cid",
      clientAuthentication: { kind: "client-secret-basic", clientSecret: "shh" },
      clientSecret: ""
    }
  }
}

export const directConfig = (...regs: ReadonlyArray<Registration>): BrowserAccess => ({
  provider: { kind: "direct", teamDomain: "", audience: "", registrations: [...regs] },
  origin: TEST_ORIGIN,
  permissions: ["inference:chat", "models:read"]
})

/** A Browser for these registrations, reaching identity providers through fetch. */
export const browserFor = (
  st: Store,
  fetch: (input: string, init?: RequestInit) => Promise<Response>,
  ...regs: ReadonlyArray<Registration>
): Browser => new Browser(st, tempDir(), directConfig(...regs), fetch)

/** A cookie as a request carries it. */
export interface Cookie {
  readonly name: string
  readonly value: string
}

/** A request for target on the configured host. */
export const request = (
  method: string,
  target: string,
  headers: Record<string, string> = {},
  body?: string,
  ...cookies: ReadonlyArray<Cookie | undefined>
): AuthRequest => {
  const h = new Headers(headers)
  const jar = cookies.filter((c) => c !== undefined).map((c) => `${c.name}=${c.value}`)
  if (jar.length > 0) h.set("Cookie", jar.join("; "))
  return { method, url: target, host: "lb.example.com", headers: h, body }
}

export const get = (target: string, ...cookies: ReadonlyArray<Cookie | undefined>): AuthRequest =>
  request("GET", target, {}, undefined, ...cookies)

/** A form post from the configured origin. */
export const form = (target: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
  request(
    "POST",
    target,
    { Origin: TEST_ORIGIN, "Content-Type": "application/x-www-form-urlencoded", ...headers },
    encodeQuery(new Map(Object.entries(fields).map(([k, v]) => [k, [v]])))
  )

export const cookieNamed = (resp: Response, name: string) => responseCookies(resp).find((c) => c.name === name)

/** Runs startLogin and the callback; mutate may tamper with the authorization response. */
export const login = async (
  b: Browser,
  f: FakeIdP,
  mutate?: (q: Map<string, Array<string>>, state: Cookie) => Cookie,
  runner: <A, E>(e: Effect.Effect<A, E>) => Promise<A> = quiet
): Promise<Response> => {
  const start = await runner(b.startLogin(get("/app/login")))
  expect(start.status).toBe(303)
  const loc = start.headers.get("Location") ?? ""
  expect(loc.startsWith(f.url + "/authorize?")).toBe(true)
  const q = parseQuery(loc.slice(loc.indexOf("?") + 1)).values
  const v = (k: string) => q.get(k)?.[0] ?? ""
  expect([v("code_challenge_method"), v("redirect_uri"), v("client_id")]).toEqual([
    "S256",
    TEST_ORIGIN + OIDC_CALLBACK_PATH,
    "cid"
  ])
  f.challenge = v("code_challenge")
  f.nonce = v("nonce")
  const stateCookie = cookieNamed(start, LOGIN_STATE_COOKIE)
  expect(stateCookie?.raw).toContain("Secure")
  expect(stateCookie?.raw).toContain("HttpOnly")
  expect(stateCookie?.value).toBe(v("state"))
  let state: Cookie = { name: LOGIN_STATE_COOKIE, value: stateCookie?.value ?? "" }
  const back = new Map<string, Array<string>>([
    ["state", [v("state")]],
    ["code", ["good-code"]]
  ])
  if (mutate !== undefined) state = mutate(back, state)
  return runner(b.completeLogin(get(OIDC_CALLBACK_PATH + "?" + encodeQuery(back), state)))
}

/** Signs in through f and gives the session cookie. */
export const signIn = async (b: Browser, f: FakeIdP): Promise<Cookie | undefined> =>
  cookieNamed(await login(b, f), "__Host-localbase-session")

export const text = (resp: Response): Promise<string> => resp.text()

export const runEffect = <A, E>(e: Effect.Effect<A, E>) => run(e)
