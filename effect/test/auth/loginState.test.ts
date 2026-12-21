// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/auth/login_state_test.go. */
import { describe, expect, test } from "bun:test"
import {
  LOGIN_STATE_COOKIE,
  MAX_SPENT_STATES,
  OIDC_CALLBACK_PATH,
  s256,
  SESSION_COOKIE
} from "../../src/auth/browser.ts"
import { randomToken } from "../../src/auth/users.ts"
import { encodeQuery, parseQuery } from "../../src/auth/web.ts"
import { quiet, setup, testStore } from "./helpers.ts"
import { browserFor, type Cookie, cookieNamed, FakeIdP, get, login } from "./idp.ts"

setup()

const oidcBrowser = async () => {
  const f = new FakeIdP()
  return { f, b: browserFor(await testStore(), f.fetch, f.registration()) }
}

const STATE_RANDOM = 24

describe("login state", () => {
  test("requests from anyone cannot push out a sign-in", async () => {
    const { f, b } = await oidcBrowser()
    let flood: Promise<unknown> = Promise.resolve()
    const resp = await login(b, f, (_q, state) => {
      flood = Promise.all(Array.from({ length: 5000 }, () => quiet(b.startLogin(get("/app/login")))))
      return state
    })
    await flood
    expect(cookieNamed(resp, SESSION_COOKIE)).toBeDefined()
  })

  test("starting a sign-in keeps nothing", async () => {
    const { b } = await oidcBrowser()
    for (let i = 0; i < 1000; i++) await quiet(b.startLogin(get("/app/login")))
    expect(b.spentStates).toBe(0)
  })

  test("login states cannot be forged", async () => {
    const { b } = await oidcBrowser()
    const soon = Date.now() + 60_000
    const good = b.newLoginState("idp", soon)
    expect(b.loginStateOf(good)).toBeDefined()
    const raw = Buffer.from(good, "base64url")
    const extended = Buffer.from(raw)
    extended.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000) + 86400), STATE_RANDOM)
    const flipped = Buffer.from(raw)
    flipped[flipped.length - 1] = flipped[flipped.length - 1]! ^ 1
    const short = raw.subarray(0, raw.length - 1)
    const { b: other } = await oidcBrowser()
    const forged: Record<string, string> = {
      extended: extended.toString("base64url"),
      "a changed MAC": flipped.toString("base64url"),
      "too short": short.toString("base64url"),
      "not base64": "!!!!",
      empty: "",
      "a random token": randomToken(64),
      "another process": other.newLoginState("idp", soon),
      "another provider": b.newLoginState("gone", soon)
    }
    for (const [name, v] of Object.entries(forged)) expect([name, b.loginStateOf(v)]).toEqual([name, undefined])
    const got = b.loginStateOf(good)!
    expect(got.registration).toBe("idp")
    expect(got.verifier).not.toBe("")
    expect(got.nonce).not.toBe("")
    expect(got.verifier).not.toBe(got.nonce)
    expect(b.loginStateOf(good)).toEqual(got)
    expect(got.expires).toBe(Math.floor(soon / 1000))
    const second = b.loginStateOf(b.newLoginState("idp", soon))!
    expect(second.verifier).not.toBe(got.verifier)
    expect(second.nonce).not.toBe(got.nonce)
    expect(got.verifier.length).toBeGreaterThanOrEqual(43)
    expect(got.verifier.length).toBeLessThanOrEqual(128)
  })

  test("a login state that has not expired works", async () => {
    const { f, b } = await oidcBrowser()
    const resp = await login(b, f, (q, s) => {
      const later = b.newLoginState("idp", Date.now() + 30_000)
      const st = b.loginStateOf(later)!
      f.challenge = s256(st.verifier)
      f.nonce = st.nonce
      q.set("state", [later])
      return { name: s.name, value: later }
    })
    expect(cookieNamed(resp, SESSION_COOKIE)).toBeDefined()
  })

  test("a captured callback cannot be replayed", async () => {
    const { f, b } = await oidcBrowser()
    let back = new Map<string, Array<string>>()
    let state: Cookie = { name: "", value: "" }
    const first = await login(b, f, (q, s) => {
      back = q
      state = s
      return s
    })
    expect(cookieNamed(first, SESSION_COOKIE)).toBeDefined()
    const replay = async () =>
      cookieNamed(
        await quiet(b.completeLogin(get(OIDC_CALLBACK_PATH + "?" + encodeQuery(back), state))),
        SESSION_COOKIE
      )
    expect(await replay()).toBeUndefined()
    for (let i = 0; i < 5000; i++) {
      const s = b.newLoginState("idp", Date.now() + 60_000)
      const q = new Map([
        ["state", [s]],
        ["code", ["bad"]]
      ])
      await quiet(
        b.completeLogin(get(OIDC_CALLBACK_PATH + "?" + encodeQuery(q), { name: LOGIN_STATE_COOKIE, value: s }))
      )
    }
    expect(b.spentStates).toBe(1)
    expect(await replay()).toBeUndefined()
  })

  test("a callback cannot be raced with itself", async () => {
    const { b } = await oidcBrowser()
    const soon = Math.floor(Date.now() / 1000) + 60
    const wins = Array.from({ length: 100 }, () => b.spendLoginState("same", soon)).filter(Boolean).length
    expect(wins).toBe(1)
    b.unspendLoginState("same")
    expect(b.spendLoginState("same", soon)).toBe(true)
  })

  test("spent states are bounded", async () => {
    const { b } = await oidcBrowser()
    const soon = Math.floor(Date.now() / 1000) + 60
    for (let i = 0; i < MAX_SPENT_STATES + 500; i++) b.spendLoginState(`s${i}`, soon)
    expect(b.spentStates).toBeLessThanOrEqual(MAX_SPENT_STATES)
    const { b: c } = await oidcBrowser()
    c.spendLoginState("old", Math.floor(Date.now() / 1000) - 1)
    c.spendLoginState("new", soon)
    expect([c.isSpent("old"), c.isSpent("new")]).toEqual([false, true])
  })

  test("the secrets come from the state and a key", async () => {
    const { b } = await oidcBrowser()
    const { b: other } = await oidcBrowser()
    const state = b.newLoginState("idp", Date.now() + 60_000)
    const mine = b.loginStateOf(state)!
    expect(other.loginStateOf(state)).toBeUndefined()
    const body = Buffer.from(state, "base64url").subarray(0, STATE_RANDOM + 8)
    const resigned = Buffer.concat([body, other.loginStateMAC("state", "idp", body)]).toString("base64url")
    const theirs = other.loginStateOf(resigned)!
    expect(theirs.verifier).not.toBe(mine.verifier)
    expect(theirs.nonce).not.toBe(mine.nonce)
    expect(state.includes(mine.verifier) || state.includes(mine.nonce)).toBe(false)
    const resp = await quiet(b.startLogin(get("/app/login")))
    const loc = resp.headers.get("Location") ?? ""
    const q = parseQuery(loc.slice(loc.indexOf("?") + 1)).values
    const v = (k: string) => q.get(k)?.[0] ?? ""
    const st = b.loginStateOf(v("state"))!
    expect(loc.includes(st.verifier)).toBe(false)
    expect([v("code_challenge"), v("nonce")]).toEqual([s256(st.verifier), st.nonce])
    const c = cookieNamed(resp, LOGIN_STATE_COOKIE)
    expect(c?.value).toBe(v("state"))
    expect(c?.raw).toContain("HttpOnly")
    expect(c?.raw).toContain("Secure")
  })

  test("a state only finishes in its own browser", async () => {
    const { f, b } = await oidcBrowser()
    const swaps: Record<string, (s: Cookie) => Cookie> = {
      "no cookie": () => ({ name: "other", value: "o".repeat(43) }),
      "another sign-in's cookie": (s) => ({ name: s.name, value: b.newLoginState("idp", Date.now() + 60_000) })
    }
    for (const [name, swap] of Object.entries(swaps))
      expect([name, cookieNamed(await login(b, f, (_q, s) => swap(s)), SESSION_COOKIE)]).toEqual([name, undefined])
  })
})
