// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/auth/login_switch_test.go and policy_session_test.go. */
import { describe, expect, test } from "bun:test"
import { registration } from "../../src/auth/access.ts"
import { LOGIN_STATE_COOKIE, MAGIC_CALLBACK_PATH, OIDC_CALLBACK_PATH, SESSION_COOKIE } from "../../src/auth/browser.ts"
import { encodeQuery, parseQuery } from "../../src/auth/web.ts"
import { close } from "../store/helpers.ts"
import { quiet, setup, testStore } from "./helpers.ts"
import { browserFor, cookieNamed, FakeIdP, form, get } from "./idp.ts"

setup()

const fixture = async () => {
  const f = new FakeIdP()
  return { f, b: browserFor(await testStore(), f.fetch, f.registration()) }
}

const queryOfLocation = (resp: Response) => {
  const loc = resp.headers.get("Location") ?? ""
  return parseQuery(loc.slice(loc.indexOf("?") + 1)).values
}

describe("switching account", () => {
  test("only switch=1 asks for the account chooser", async () => {
    const { b } = await fixture()
    const prompt = async (target: string) => {
      const resp = await quiet(b.startLogin(get(target)))
      expect(resp.status).toBe(303)
      return queryOfLocation(resp).get("prompt")?.[0]
    }
    expect(await prompt("/app/login")).toBeUndefined()
    expect(await prompt("/app/login?switch=1")).toBe("select_account")
    for (const other of ["/app/login?switch=0", "/app/login?switch=true", "/app/login?switch="])
      expect([other, await prompt(other)]).toEqual([other, undefined])
    expect(await prompt("/app/login?switch=1&prompt=none")).toBe("select_account")
    expect(await prompt("/app/login?provider=idp&switch=1")).toBe("select_account")
  })

  test("the switch survives the chooser", async () => {
    const f = new FakeIdP()
    const b = browserFor(await testStore(), f.fetch, f.registration("one"), f.registration("two"))
    const page = async (target: string) => (await quiet(b.startLogin(get(target)))).text()
    expect(await page("/app/login?switch=1")).toContain("/app/login?provider=one&switch=1")
    expect(await page("/app/login")).not.toContain("switch")
  })

  test("the switch keeps the sign-in flow", async () => {
    const { f, b } = await fixture()
    const plain = queryOfLocation(await quiet(b.startLogin(get("/app/login"))))
    const resp = await quiet(b.startLogin(get("/app/login?switch=1")))
    const switched = queryOfLocation(resp)
    expect([...switched.keys()].filter((k) => k !== "prompt").sort()).toEqual([...plain.keys()].sort())
    for (const k of ["state", "nonce", "code_challenge"]) {
      expect(switched.get(k)?.[0]).toBeTruthy()
      expect(switched.get(k)?.[0]).not.toBe(plain.get(k)?.[0])
    }
    f.challenge = switched.get("code_challenge")?.[0] ?? ""
    f.nonce = switched.get("nonce")?.[0] ?? ""
    const state = cookieNamed(resp, LOGIN_STATE_COOKIE)
    expect(state?.value).toBe(switched.get("state")?.[0])
    const back = encodeQuery(
      new Map([
        ["state", [state?.value ?? ""]],
        ["code", ["good-code"]]
      ])
    )
    const cookie = { name: LOGIN_STATE_COOKIE, value: state?.value ?? "" }
    const first = await quiet(b.completeLogin(get(OIDC_CALLBACK_PATH + "?" + back, cookie)))
    expect(cookieNamed(first, SESSION_COOKIE)).toBeDefined()
    const again = await quiet(b.completeLogin(get(OIDC_CALLBACK_PATH + "?" + back, cookie)))
    expect(cookieNamed(again, SESSION_COOKIE)).toBeUndefined()
  })
})

describe("a sign-in the database cannot finish", () => {
  test("fails, with no session and no cookie for one", async () => {
    const st = await testStore()
    const reg = registration({
      kind: "oidc",
      id: "idp",
      name: "IdP",
      issuer: "https://idp.example",
      clientId: "c",
      clientAuthentication: { kind: "none", clientSecret: "" }
    })
    const b = browserFor(st, fetch, reg)
    await close(st)
    const resp = await quiet(
      b.establish({ issuer: reg.issuer, subject: "s", verifiedEmail: "person@example.com" }, "owner")
    )
    expect(resp.status).toBe(303)
    expect(resp.headers.get("Location")).toContain("signin=failed")
    expect(cookieNamed(resp, SESSION_COOKIE)?.value ?? "").toBe("")

    const st2 = await testStore()
    const m = browserFor(st2, fetch, registration({ kind: "magic-link", id: "email", name: "Email" }))
    await close(st2)
    const magic = await quiet(
      m.completeMagicLink(form(MAGIC_CALLBACK_PATH, { token: "a".repeat(43) }, { "Sec-Fetch-Site": "same-origin" }))
    )
    expect(magic.headers.get("Location")).toContain("signin=failed")
    expect(cookieNamed(magic, SESSION_COOKIE)?.value ?? "").toBe("")
  })
})
