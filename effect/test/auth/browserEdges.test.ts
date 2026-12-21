// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/auth/browser_edges_char_test.go. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { createHash } from "node:crypto"
import { registration } from "../../src/auth/access.ts"
import { Browser, type Deliver, MAGIC_CALLBACK_PATH, MAGIC_REQUEST_PATH } from "../../src/auth/browser.ts"
import { magicIssuer } from "../../src/auth/issuers.ts"
import { binding } from "../../src/auth/policy.ts"
import { applyPolicy } from "../../src/auth/policyStore.ts"
import { consumeMagicLink, inviteUser, issueMagicLink, randomToken, revokeMagicLink } from "../../src/auth/users.ts"
import { run, tempDir } from "../store/helpers.ts"
import { capture, count, quiet, setup, sqlExec, TEST_ORIGIN, testStore } from "./helpers.ts"
import { browserFor, form, request } from "./idp.ts"

setup()

const magicReg = () => registration({ kind: "magic-link", id: "email", name: "Email" })
const magic = magicIssuer(TEST_ORIGIN)

const magicFixture = async (): Promise<Browser> => {
  const st = await testStore()
  const b = browserFor(st, fetch, magicReg())
  await run(
    applyPolicy(st, {
      roles: [{ name: "chat", description: "Chat", permissions: ["inference:chat", "access:manage"] }],
      bindings: [binding({ kind: "subject", role: "chat", issuer: "https://id.example.com", subject: "owner" })],
      defaultRole: undefined
    })
  )
  await run(inviteUser(st, "friend@example.com", ["chat"], magic))
  return b
}

describe("browser edges", () => {
  test("sameOriginStream", async () => {
    const st = await testStore()
    const b = browserFor(st, fetch, magicReg())
    const mk = (method: string, host: string, headers: Record<string, string> = {}) => ({
      ...request(method, "/app/api/_localbase/runs/r/events", headers),
      host
    })
    const cases: Record<string, [ReturnType<typeof mk>, boolean]> = {
      "no markers at all": [mk("GET", "lb.example.com"), true],
      "same origin": [mk("GET", "lb.example.com", { "Sec-Fetch-Site": "same-origin", Origin: TEST_ORIGIN }), true],
      "another host": [mk("GET", "other.example.com"), false],
      "not a GET": [mk("POST", "lb.example.com", { Origin: TEST_ORIGIN }), false],
      "cross site": [mk("GET", "lb.example.com", { "Sec-Fetch-Site": "cross-site" }), false],
      "same site is not it": [mk("GET", "lb.example.com", { "Sec-Fetch-Site": "same-site" }), false],
      "another origin": [mk("GET", "lb.example.com", { Origin: "https://evil.example.com" }), false],
      "http origin": [mk("GET", "lb.example.com", { Origin: "http://lb.example.com" }), false]
    }
    for (const [name, [r, want]] of Object.entries(cases)) expect([name, b.sameOriginStream(r)]).toEqual([name, want])
    expect(new Browser(st, tempDir(), undefined).sameOriginStream(mk("GET", "lb.example.com"))).toBe(false)
  })

  test("the magic-link page", async () => {
    const b = browserFor(await testStore(), fetch, magicReg())
    const resp = b.magicLinkPage()
    expect([
      resp.headers.get("Cache-Control"),
      resp.headers.get("Referrer-Policy"),
      resp.headers.get("X-Content-Type-Options")
    ]).toEqual(["no-store", "same-origin", "nosniff"])
    const body = await resp.text()
    const script = /<script>([\s\S]*?)<\/script>/.exec(body)?.[1]
    expect(script).toBeDefined()
    const sum = createHash("sha256").update(script!).digest("base64")
    const csp = resp.headers.get("Content-Security-Policy") ?? ""
    expect(csp).toContain(`script-src 'sha256-${sum}'`)
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("form-action 'self'")
    expect(body).toContain(`action="${MAGIC_CALLBACK_PATH}"`)
    expect(script).toContain("location.hash")
    expect(script).toContain("history.replaceState")
  })

  test("revoking a magic link", async () => {
    const b = await magicFixture()
    const { token } = await run(issueMagicLink(b.store, "friend@example.com", magic))
    expect(token).not.toBe("")
    await run(revokeMagicLink(b.store, "not-a-token"))
    await run(revokeMagicLink(b.store, randomToken(32)))
    expect(await count(b.store, `SELECT count(*) FROM auth_magic_link_tokens`)).toBe(1)
    await run(revokeMagicLink(b.store, token))
    expect(await run(consumeMagicLink(b.store, token, magic))).toBeUndefined()
    expect((await run(issueMagicLink(b.store, "friend@example.com", magic))).token).not.toBe("")
  })

  test("an expired magic link", async () => {
    const b = await magicFixture()
    const { token } = await run(issueMagicLink(b.store, "friend@example.com", magic))
    await sqlExec(
      b.store,
      `UPDATE auth_magic_link_tokens SET expires_at = ?`,
      new Date(Date.now() - 1000).toISOString()
    )
    expect(await run(consumeMagicLink(b.store, token, magic))).toBeUndefined()
    for (const bad of ["", "short", "!".repeat(43)])
      expect(await run(consumeMagicLink(b.store, bad, magic))).toBeUndefined()
  })

  test("a failed delivery revokes the link and logs neither token nor address", async () => {
    const b = await magicFixture()
    const log = capture()
    let link = ""
    const deliver: Deliver = (_to, l) =>
      Effect.suspend(() => {
        link = l
        return Effect.fail(new Error("the mail server said no"))
      })
    const resp = await log.runner(
      b.requestMagicLink(form(MAGIC_REQUEST_PATH + "?provider=email", { email: "friend@example.com" }), deliver)
    )
    expect(resp.status).toBe(200)
    expect(await resp.text()).toContain("Check your email")
    await log.runner(b.awaitMagicWork())
    expect(await count(b.store, `SELECT count(*) FROM auth_magic_link_tokens`)).toBe(0)
    expect(log.text()).toContain("auth.magic-link-delivery-failed")
    const token = link.slice(link.indexOf("#") + 1)
    expect(token).not.toBe("")
    expect(log.text().includes(token) || log.text().includes("friend@example.com")).toBe(false)
  })

  test("a request naming another provider, or none, sends nothing", async () => {
    const b = await magicFixture()
    for (const target of [MAGIC_REQUEST_PATH, MAGIC_REQUEST_PATH + "?provider=other"]) {
      let sent = 0
      const resp = await quiet(
        b.requestMagicLink(form(target, { email: "friend@example.com" }), () => Effect.sync(() => void sent++))
      )
      expect([target, resp.status, (await resp.text()).includes("Check your email")]).toEqual([target, 200, true])
      await run(b.awaitMagicWork())
      expect([target, sent]).toEqual([target, 0])
    }
  })
})

/** internal/auth/browser_setup_test.go, as far as the parts can be seen from outside. */
describe("new Browser", () => {
  test("sets up what sign-in needs", async () => {
    const st = await testStore()
    const root = tempDir()
    const cfg = {
      origin: TEST_ORIGIN,
      permissions: [],
      provider: {
        kind: "direct",
        teamDomain: "",
        audience: "",
        registrations: [
          registration({ kind: "oidc", id: "idp", issuer: "https://idp.example.com", clientId: "client" }),
          registration({ kind: "magic-link", id: "mail" })
        ]
      }
    }
    for (const c of [cfg, undefined]) {
      const b = new Browser(st, root, c)
      expect([b.store === st, b.root, b.config === c]).toEqual([true, root, true])
      expect([b.spentStates, b.magicWorking]).toEqual([0, 0])
      expect([b.failedLog.everyMs, b.failedLog.burst]).toEqual([60_000, 20])
      expect(b.cfJWKS).toBeUndefined()
    }
    const b = new Browser(st, root, cfg)
    expect([...b.oidc.keys()]).toEqual(["idp"])
    expect(b.oidc.get("idp")?.reg.id).toBe("idp")
    const other = new Browser(st, root, cfg)
    expect(other.loginStateOf(b.newLoginState("idp", Date.now() + 60_000))).toBeUndefined()
  })
})
