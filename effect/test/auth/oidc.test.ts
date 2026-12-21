// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/auth/oidc_char_test.go. */
import { describe, expect, test } from "bun:test"
import * as crypto from "node:crypto"
import { type Browser, OIDC_CALLBACK_PATH, s256, SESSION_COOKIE } from "../../src/auth/browser.ts"
import { binding } from "../../src/auth/policy.ts"
import { applyPolicy } from "../../src/auth/policyStore.ts"
import { SESSION_IDLE_TTL_MS } from "../../src/auth/users.ts"
import { encodeQuery } from "../../src/auth/web.ts"
import { run } from "../store/helpers.ts"
import { capture, count, quiet, setup, sqlExec, TEST_ORIGIN, testStore } from "./helpers.ts"
import { browserFor, type Cookie, cookieNamed, FakeIdP, get, login } from "./idp.ts"

setup()

const fixture = async () => {
  const f = new FakeIdP()
  return { f, b: browserFor(await testStore(), f.fetch, f.registration()) }
}

const refused = (name: string, resp: Response) =>
  expect([name, resp.headers.get("Location"), cookieNamed(resp, SESSION_COOKIE)]).toEqual([
    name,
    TEST_ORIGIN + "/app?signin=failed",
    undefined
  ])

const enc = (b: Uint8Array | string) => Buffer.from(b).toString("base64url")
const segment = (v: unknown) => enc(JSON.stringify(v))

const alive = async (b: Browser, c: Cookie | undefined) =>
  (await quiet(b.authenticate(get("/app/session", c)))).identity !== undefined

describe("OIDC", () => {
  test("a state works once", async () => {
    const { b, f } = await fixture()
    let back = new Map<string, Array<string>>()
    let state: Cookie = { name: "", value: "" }
    const first = await login(b, f, (q, s) => ((back = q), (state = s), s))
    expect(cookieNamed(first, SESSION_COOKIE)).toBeDefined()
    refused("replayed", await quiet(b.completeLogin(get(OIDC_CALLBACK_PATH + "?" + encodeQuery(back), state))))
    let again = new Map<string, Array<string>>()
    let good: Cookie = { name: "", value: "" }
    refused(
      "mismatch",
      await login(b, f, (q, s) => {
        again = q
        good = s
        return { name: s.name, value: "o".repeat(43) }
      })
    )
    const resp = await quiet(b.completeLogin(get(OIDC_CALLBACK_PATH + "?" + encodeQuery(again), good)))
    expect(cookieNamed(resp, SESSION_COOKIE)).toBeDefined()
  })

  test("an expired state", async () => {
    const { b, f } = await fixture()
    refused(
      "expired state",
      await login(b, f, (q, s) => {
        const old = b.newLoginState("idp", Date.now() - 1000)
        const st = b.loginStateOf(old)!
        f.challenge = s256(st.verifier)
        f.nonce = st.nonce
        q.set("state", [old])
        return { name: s.name, value: old }
      })
    )
  })

  test("forged tokens", async () => {
    const { b, f } = await fixture()
    const other = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
    const tampers: Record<string, (token: string, claims: Record<string, unknown>) => string> = {
      "corrupt signature": (token) => {
        const i = token.lastIndexOf(".")
        const sig = Buffer.from(token.slice(i + 1), "base64url")
        sig[0] = sig[0]! ^ 0xff
        return token.slice(0, i + 1) + enc(sig)
      },
      "another key's signature": (_t, claims) => {
        const signed = segment({ alg: "RS256", kid: "k1", typ: "JWT" }) + "." + segment(claims)
        return signed + "." + enc(crypto.sign("sha256", Buffer.from(signed), other.privateKey))
      },
      "changed claims": (token, claims) => {
        const parts = token.split(".")
        return `${parts[0]}.${segment({ ...claims, sub: "someone-else" })}.${parts[2]}`
      },
      "alg none": (_t, claims) => segment({ alg: "none", typ: "JWT" }) + "." + segment(claims) + ".",
      HS256: (_t, claims) =>
        segment({ alg: "HS256", kid: "k1", typ: "JWT" }) + "." + segment(claims) + "." + enc("sig"),
      "not a token": () => "garbage"
    }
    for (const [name, tamper] of Object.entries(tampers)) {
      f.tamper = tamper
      refused(name, await login(b, f))
    }
  })

  test("signing in is not being allowed in", async () => {
    const { b, f } = await fixture()
    await run(
      applyPolicy(b.store, {
        roles: [{ name: "chat", description: "Chat", permissions: ["inference:chat", "access:manage"] }],
        bindings: [binding({ kind: "email", role: "chat", email: "owner@example.com", issuer: f.url })],
        defaultRole: undefined
      })
    )
    f.claims = {}
    const session = cookieNamed(await login(b, f), SESSION_COOKIE)
    const { identity } = await quiet(b.authenticate(get("/app/session", session)))
    expect((await quiet(b.authorize(identity!))).permissions).toEqual(["inference:chat", "access:manage"])
    const cases: Record<string, Record<string, unknown>> = {
      "another address": { sub: "user-2", email: "someone@example.com" },
      "unverified, as owner": { sub: "user-3", email_verified: false },
      "no address": { sub: "user-4", email: undefined, email_verified: undefined }
    }
    for (const [name, claims] of Object.entries(cases)) {
      f.claims = claims
      const resp = await login(b, f)
      expect([name, resp.status, cookieNamed(resp, SESSION_COOKIE)]).toEqual([name, 403, undefined])
    }
  })

  test("session expiry", async () => {
    const { b, f } = await fixture()
    const session = async () => {
      f.claims = {}
      const c = cookieNamed(await login(b, f), SESSION_COOKIE)
      expect(c).toBeDefined()
      return c
    }
    const now = Date.now()
    let c = await session()
    expect(await alive(b, c)).toBe(true)
    await sqlExec(b.store, `UPDATE auth_browser_sessions SET idle_expires_at = ?`, now - 1)
    expect(await alive(b, c)).toBe(false)
    expect(await count(b.store, `SELECT count(*) FROM auth_browser_sessions`)).toBe(0)
    c = await session()
    await sqlExec(b.store, `UPDATE auth_browser_sessions SET absolute_expires_at = ?`, now - 1)
    expect(await alive(b, c)).toBe(false)
    c = await session()
    await sqlExec(
      b.store,
      `UPDATE auth_browser_sessions SET last_seen_at = ?, idle_expires_at = ?`,
      now - 7_200_000,
      now + 60_000
    )
    expect(await alive(b, c)).toBe(true)
    expect(await count(b.store, `SELECT idle_expires_at FROM auth_browser_sessions`)).toBeGreaterThanOrEqual(
      now + SESSION_IDLE_TTL_MS - 60_000
    )
    c = await session()
    await sqlExec(b.store, `UPDATE auth_browser_sessions SET issuer = 'https://gone.example.com'`)
    expect(await alive(b, c)).toBe(false)
    c = await session()
    const twice = get("/app/session", c, c)
    expect((await quiet(b.authenticate(twice))).identity).toBeUndefined()
  })

  test("logs no credentials", async () => {
    const { b, f } = await fixture()
    const log = capture()
    let state = ""
    const tokens: Array<string> = []
    f.tamper = (token) => {
      tokens.push(token)
      return token.slice(0, -8) + "AAAAAAAA"
    }
    refused("forged", await login(b, f, (q, s) => ((state = q.get("state")?.[0] ?? ""), s), log.runner))
    f.tamper = undefined
    f.claims = { nonce: "wrong-nonce" }
    refused("wrong nonce", await login(b, f, undefined, log.runner))
    const got = log.text()
    expect(got).not.toBe("")
    for (const secret of [...tokens, "good-code", "shh", state, "wrong-nonce"])
      if (secret !== "") expect(got.includes(secret)).toBe(false)
  })
})
