// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** An OpenID provider reached through the Browser's fetch, and requests as the browser layer reads them. */
import { expect } from "bun:test"
import * as crypto from "node:crypto"
import type { Registration } from "../../src/auth/access.ts"
import { Browser, LOGIN_STATE_COOKIE, OIDC_CALLBACK_PATH, s256, SESSION_COOKIE } from "../../src/auth/browser.ts"
import { type AuthRequest, encodeQuery, parseQuery, responseCookies } from "../../src/auth/web.ts"
import type { Store } from "../../src/store/handle.ts"
import { tempDir } from "../store/helpers.ts"
import { direct, quiet, type Runner, TEST_ORIGIN, testStore } from "./helpers.ts"

export type Claims = Record<string, unknown>

/** claims with overrides, where undefined removes one. */
export const withClaims = (claims: Claims, overrides: Claims): Claims =>
  Object.fromEntries(Object.entries({ ...claims, ...overrides }).filter(([, v]) => v !== undefined))

export const segment = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url")

export const signRS256 = (key: crypto.KeyObject, claims: Claims): string => {
  const signed = segment({ alg: "RS256", kid: "k1", typ: "JWT" }) + "." + segment(claims)
  return signed + "." + crypto.sign("sha256", Buffer.from(signed), key).toString("base64url")
}

let next = 0

/** Signs ID tokens with an RSA key, and checks the client's secret, code, redirect and PKCE verifier. */
export class FakeIdP {
  readonly url = `https://idp${++next}.example`
  readonly key = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
  challenge = ""
  nonce = ""
  claims: Claims = {}
  /** Replaces the signed token. */
  tamper: ((token: string, claims: Claims) => string) | undefined = undefined

  sign(claims: Claims): string {
    return signRS256(this.key.privateKey, claims)
  }

  readonly fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(input)
    if (u.origin !== this.url) throw new Error("connection refused")
    switch (u.pathname) {
      case "/.well-known/openid-configuration":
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
        const claims = withClaims(
          {
            iss: this.url,
            aud: "cid",
            sub: "user-1",
            nonce: this.nonce,
            email: "Owner@Example.com",
            email_verified: true,
            iat: now,
            exp: now + 3600
          },
          this.claims
        )
        const token = this.sign(claims)
        return Response.json({ id_token: this.tamper?.(token, claims) ?? token })
      }
    }
    return new Response(null, { status: 404 })
  }

  registration(id = "idp"): Registration {
    return {
      kind: "oidc",
      id,
      name: "IdP",
      issuer: this.url,
      clientId: "cid",
      clientAuthentication: { kind: "client-secret-basic", clientSecret: "shh" }
    }
  }
}

const SOME_PERMISSIONS = ["inference:chat", "models:read"]

export const browserFor = (
  st: Store,
  fetch: (input: string, init?: RequestInit) => Promise<Response>,
  ...regs: Array<Registration>
): Browser => new Browser(st, tempDir(), direct(SOME_PERMISSIONS, ...regs), fetch)

/** A Browser with one OpenID provider. Everyone gets permissions unless the store has a policy. */
export const oidcBrowser = async (permissions = SOME_PERMISSIONS) => {
  const f = new FakeIdP()
  return { f, b: new Browser(await testStore(), tempDir(), direct(permissions, f.registration()), f.fetch) }
}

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

const encode = (fields: Record<string, string>) =>
  encodeQuery(new Map(Object.entries(fields).map(([k, v]) => [k, [v]])))

/** A form post from the configured origin. */
export const form = (target: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
  request(
    "POST",
    target,
    { Origin: TEST_ORIGIN, "Content-Type": "application/x-www-form-urlencoded", ...headers },
    encode(fields)
  )

export const cookieNamed = (resp: Response, name: string) => responseCookies(resp).find((c) => c.name === name)

export const sessionOf = (resp: Response) => cookieNamed(resp, SESSION_COOKIE)

/** What a failed sign-in answers: back to the app, with no session. */
export const expectSignInFailed = (resp: Response) =>
  expect([resp.headers.get("Location"), sessionOf(resp)?.value ?? ""]).toEqual([TEST_ORIGIN + "/app?signin=failed", ""])

/** The provider's answer, and the state cookie the browser sends with it. */
export interface Callback {
  query: Record<string, string>
  cookie: Cookie
}

/** Starts a sign-in, with what the provider would send back. */
export const startSignIn = async (b: Browser, f: FakeIdP, target = "/app/login", runner: Runner = quiet) => {
  const start = await runner(b.startLogin(get(target)))
  const location = new URL(start.headers.get("Location") ?? "about:blank")
  expect([start.status, location.origin + location.pathname]).toEqual([303, f.url + "/authorize"])
  const sent = (k: string) => location.searchParams.get(k) ?? ""
  f.challenge = sent("code_challenge")
  f.nonce = sent("nonce")
  const callback: Callback = {
    query: { state: sent("state"), code: "good-code" },
    cookie: { name: LOGIN_STATE_COOKIE, value: cookieNamed(start, LOGIN_STATE_COOKIE)?.value ?? "" }
  }
  return { start, location, sent, callback }
}

export const finishSignIn = (b: Browser, c: Callback, runner: Runner = quiet) =>
  runner(b.completeLogin(get(OIDC_CALLBACK_PATH + "?" + encode(c.query), c.cookie)))

/** Signs in. change may alter the provider's answer first. */
export const login = async (
  b: Browser,
  f: FakeIdP,
  change: (c: Callback) => void = () => {},
  runner: Runner = quiet
): Promise<Response> => {
  const { callback } = await startSignIn(b, f, "/app/login", runner)
  change(callback)
  return finishSignIn(b, callback, runner)
}

/** Who a session cookie signs in. */
export const whoIs = (b: Browser, ...cookies: ReadonlyArray<Cookie | undefined>) =>
  quiet(b.authenticate(get("/app/session", ...cookies)))
