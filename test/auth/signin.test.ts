// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import * as crypto from "node:crypto"
import { PERMISSIONS } from "../../src/auth/auth.ts"
import {
  Browser,
  browserOwnerId,
  LOGIN_STATE_COOKIE,
  MAGIC_CALLBACK_PATH,
  MAX_SPENT_STATES,
  s256
} from "../../src/auth/browser.ts"
import { starterPolicy } from "../../src/auth/policy.ts"
import { applyPolicy } from "../../src/auth/policyStore.ts"
import { noAccessPage } from "../../src/auth/respond.ts"
import { inviteUser } from "../../src/auth/users.ts"
import { Sampler } from "../../src/obs/sampler.ts"
import { close, run, tempDir } from "../store/helpers.ts"
import {
  byEmail,
  capture,
  chatAndBoss,
  count,
  direct,
  magicReg,
  oidcReg,
  policy,
  quiet,
  role,
  setup,
  TEST_ORIGIN,
  testStore
} from "./helpers.ts"
import {
  browserFor,
  type Callback,
  type Claims,
  cookieNamed,
  expectSignInFailed,
  FakeIdP,
  finishSignIn,
  form,
  get,
  login,
  oidcBrowser,
  request,
  segment,
  sessionOf,
  signRS256,
  startSignIn,
  whoIs
} from "./idp.ts"

setup()

const soon = () => Date.now() + 60_000

describe("OpenID Connect sign-in", () => {
  test("signs in with PKCE, a nonce and a private state cookie, then signs out", async () => {
    const { b, f } = await oidcBrowser()
    const { start, location, sent, callback } = await startSignIn(b, f)
    const state = b.loginStateOf(sent("state"))!
    expect([sent("code_challenge_method"), sent("client_id")]).toEqual(["S256", "cid"])
    expect([sent("code_challenge"), sent("nonce")]).toEqual([s256(state.verifier), state.nonce])
    expect(location.href).not.toContain(state.verifier)
    for (const attribute of ["Secure", "HttpOnly"])
      expect(cookieNamed(start, LOGIN_STATE_COOKIE)?.raw).toContain(attribute)

    const done = await finishSignIn(b, callback)
    expect([done.status, done.headers.get("Location")]).toEqual([303, TEST_ORIGIN + "/app"])
    const session = sessionOf(done)
    const { identity, owner } = await whoIs(b, session)
    expect(identity).toEqual({ issuer: f.url, subject: "user-1", verifiedEmail: "Owner@Example.com" })
    expect(owner).toBe(browserOwnerId("oidc", f.url, "user-1"))
    expect((await quiet(b.authorize(identity!))).permissions).toEqual(["inference:chat", "models:read"])

    expect((await quiet(b.logout(get("/app/logout", session)))).status).toBe(204)
    expect((await whoIs(b, session)).identity).toBeUndefined()
  })

  const past = () => Math.floor(Date.now() / 1000) - 60
  const stranger = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey
  const flipSignature = (token: string) => {
    const at = token.lastIndexOf(".") + 1
    const signature = Buffer.from(token.slice(at), "base64url")
    signature[0] = signature[0]! ^ 0xff
    return token.slice(0, at) + signature.toString("base64url")
  }
  const refused: Array<
    [string, { claims?: Claims; tamper?: FakeIdP["tamper"]; change?: (c: Callback, b: Browser) => void }]
  > = [
    ["another state cookie", { change: (c) => (c.cookie = { ...c.cookie, value: "o".repeat(43) }) }],
    ["no state cookie", { change: (c) => (c.cookie = { name: "x", value: "y" }) }],
    [
      "another sign-in's cookie",
      { change: (c, b) => (c.cookie = { ...c.cookie, value: b.newLoginState("idp", soon()) }) }
    ],
    ["the provider's error", { change: (c) => (c.query["error"] = "access_denied") }],
    ["a bad code", { change: (c) => (c.query["code"] = "bad") }],
    ["the wrong nonce", { claims: { nonce: "wrong-nonce" } }],
    ["another audience", { claims: { aud: "other" } }],
    ["an expired token", { claims: { exp: past() } }],
    ["another issuer", { claims: { iss: "https://evil.example.com" } }],
    ["another authorized party", { claims: { aud: ["cid", "other"], azp: "other" } }],
    ["no subject", { claims: { sub: undefined } }],
    ["a corrupt signature", { tamper: flipSignature }],
    ["another key's signature", { tamper: (_, claims) => signRS256(stranger, claims) }],
    [
      "changed claims",
      {
        tamper: (token, claims) => {
          const [header, , signature] = token.split(".")
          return [header, segment({ ...claims, sub: "someone-else" }), signature].join(".")
        }
      }
    ],
    ["an unsigned token", { tamper: (_, claims) => segment({ alg: "none" }) + "." + segment(claims) + "." }],
    ["a token that is not one", { tamper: () => "garbage" }]
  ]
  test.each(refused)("%s leaves no session, and no credential in the log", async (_, { claims, tamper, change }) => {
    const { b, f } = await oidcBrowser()
    f.claims = claims ?? {}
    const tokens: Array<string> = []
    f.tamper = (token, c) => {
      const sent = tamper?.(token, c) ?? token
      tokens.push(sent)
      return sent
    }
    const log = capture()
    let state = ""
    const resp = await login(b, f, (c) => ((state = c.query["state"] ?? ""), change?.(c, b)), log.runner)
    expectSignInFailed(resp)
    expect(await count(b.store, `SELECT COUNT(*) FROM auth_browser_sessions`)).toBe(0)
    for (const secret of [...tokens, "good-code", "shh", state]) expect(log.text()).not.toContain(secret)
  })

  test("an address the provider has not verified is not used", async () => {
    const { b, f } = await oidcBrowser()
    f.claims = { email_verified: false }
    expect((await whoIs(b, sessionOf(await login(b, f)))).identity?.verifiedEmail).toBe("")
  })

  test.each([
    ["/app/login", null],
    ["/app/login?switch=1", "select_account"],
    ["/app/login?provider=idp&switch=1&prompt=none", "select_account"],
    ["/app/login?switch=true", null]
  ])("%s asks the provider for prompt %p", async (target, want) => {
    const { b, f } = await oidcBrowser()
    const { location, callback } = await startSignIn(b, f, target)
    expect(location.searchParams.get("prompt")).toBe(want)
    expect(sessionOf(await finishSignIn(b, callback))).toBeDefined()
  })
})

describe("login state", () => {
  test("a callback works once, and failed ones do not push out what is spent", async () => {
    const { b, f } = await oidcBrowser()
    const { callback } = await startSignIn(b, f)
    expect(sessionOf(await finishSignIn(b, callback))).toBeDefined()
    expectSignInFailed(await finishSignIn(b, callback))
    for (let i = 0; i < 20; i++) await login(b, f, (c) => (c.query["code"] = "bad"))
    expect(b.spentStates).toBe(1)
    expectSignInFailed(await finishSignIn(b, callback))
  })

  test("a state another browser tried still works in its own", async () => {
    const { b, f } = await oidcBrowser()
    const { callback } = await startSignIn(b, f)
    expectSignInFailed(await finishSignIn(b, { ...callback, cookie: { name: LOGIN_STATE_COOKIE, value: "other" } }))
    expect(sessionOf(await finishSignIn(b, callback))).toBeDefined()
  })

  test.each([
    ["not expired", 30_000, true],
    ["expired", -1000, false]
  ])("a state that is %s", async (_, ms, works) => {
    const { b, f } = await oidcBrowser()
    const resp = await login(b, f, (c) => {
      const value = b.newLoginState("idp", Date.now() + ms)
      const state = b.loginStateOf(value)!
      f.challenge = s256(state.verifier)
      f.nonce = state.nonce
      c.query["state"] = value
      c.cookie = { ...c.cookie, value }
    })
    expect(sessionOf(resp) !== undefined).toBe(works)
  })

  test("starting sign-ins keeps nothing, so a flood cannot push one out", async () => {
    const { b, f } = await oidcBrowser()
    const { callback } = await startSignIn(b, f)
    for (let i = 0; i < 500; i++) await quiet(b.startLogin(get("/app/login")))
    expect(b.spentStates).toBe(0)
    expect(sessionOf(await finishSignIn(b, callback))).toBeDefined()
  })

  test("cannot be forged, and its secrets come from this process's key", async () => {
    const { b } = await oidcBrowser()
    const { b: other } = await oidcBrowser()
    const good = b.newLoginState("idp", soon())
    const mine = b.loginStateOf(good)!
    const raw = Buffer.from(good, "base64url")
    const EXPIRES_AT = 24
    const extended = Buffer.from(raw)
    extended.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000) + 86400), EXPIRES_AT)
    const flipped = Buffer.from(raw)
    flipped[flipped.length - 1] = flipped[flipped.length - 1]! ^ 1
    const forged = {
      extended: extended.toString("base64url"),
      "a changed MAC": flipped.toString("base64url"),
      "too short": raw.subarray(0, -1).toString("base64url"),
      "not base64": "!!!!",
      empty: "",
      "another process's": other.newLoginState("idp", soon()),
      "another provider's": b.newLoginState("gone", soon())
    }
    for (const [name, value] of Object.entries(forged)) expect([name, b.loginStateOf(value)]).toEqual([name, undefined])
    const body = raw.subarray(0, EXPIRES_AT + 8)
    const resigned = Buffer.concat([body, other.loginStateMAC("state", "idp", body)]).toString("base64url")
    expect(other.loginStateOf(resigned)!.verifier).not.toBe(mine.verifier)
    expect(mine.verifier).not.toBe(mine.nonce)
  })

  test("spent states are bounded, and drop the expired ones first", async () => {
    const { b } = await oidcBrowser()
    const now = Math.floor(Date.now() / 1000)
    b.spendLoginState("old", now - 1)
    expect([b.spendLoginState("new", now + 60), b.spendLoginState("new", now + 60)]).toEqual([true, false])
    expect([b.isSpent("old"), b.isSpent("new")]).toEqual([false, true])
    for (let i = 0; i < MAX_SPENT_STATES + 500; i++) b.spendLoginState(`s${i}`, now + 60)
    expect(b.spentStates).toBeLessThanOrEqual(MAX_SPENT_STATES)
  })
})

describe("who gets in", () => {
  const vouching = async (claims: Claims) => {
    const { b, f } = await oidcBrowser([])
    f.claims = claims
    return { b, f }
  }

  test("a sign-in with no permissions gets no session and is told what to run", async () => {
    const { b, f } = await vouching({ email: "stranger@example.org" })
    await run(applyPolicy(b.store, starterPolicy("owner@example.org", f.url)))
    const log = capture()
    const resp = await login(b, f, undefined, log.runner)
    expect([resp.status, sessionOf(resp)]).toEqual([403, undefined])
    expect(await count(b.store, `SELECT COUNT(*) FROM auth_browser_sessions`)).toBe(0)
    expect(cookieNamed(resp, LOGIN_STATE_COOKIE)?.maxAge).toBe(0)
    const body = await resp.text()
    expect(body).toContain("local-base access users invite --email stranger@example.org --roles")
    expect(body).not.toContain("policy starter")
    expect(log.events("auth.signin-denied").length).toBe(1)
    expect(log.text()).not.toContain("stranger@example.org")
  })

  test("the owner of a new install is told how to start a policy, and then gets in", async () => {
    const { b, f } = await vouching({ email: "owner@example.org", sub: "owner" })
    const denied = await login(b, f)
    expect(sessionOf(denied)).toBeUndefined()
    expect(await denied.text()).toContain("local-base access policy starter --email owner@example.org")
    await run(applyPolicy(b.store, starterPolicy("owner@example.org", f.url)))
    const log = capture()
    const { identity } = await whoIs(b, sessionOf(await login(b, f, undefined, log.runner)))
    expect((await quiet(b.authorize(identity!))).permissions.length).toBe(PERMISSIONS.length)
    expect(log.events("auth.signin")[0]).toContain(`"roles":"admin"`)
    expect(log.text()).not.toContain("owner@example.org")
  })

  test("the denied page names the provider when there are several, and escapes what it quotes", async () => {
    const f = new FakeIdP()
    const access = direct([], f.registration(), oidcReg("other"))
    const b = new Browser(await testStore(), tempDir(), access, f.fetch)
    f.claims = { email: "owner@example.org" }
    const { callback } = await startSignIn(b, f, "/app/login?provider=idp")
    expect(await (await finishSignIn(b, callback)).text()).toContain("--email owner@example.org --issuer " + f.url)
    for (const hasPolicy of [false, true]) {
      const page = noAccessPage(`"<i>x</i>"@example.org`, "https://example.org/<b>", hasPolicy)
      expect(page).toContain("&lt;i&gt;")
      expect(page).not.toMatch(/<i>|<b>/)
    }
  })

  test("a policy decides by the verified address, through the provider it names", async () => {
    const { b, f } = await oidcBrowser()
    const owner = policy([role("owner", ...PERMISSIONS)], [byEmail("owner", "owner@example.com", f.url)])
    await run(applyPolicy(b.store, owner))
    const { identity } = await whoIs(b, sessionOf(await login(b, f)))
    expect((await quiet(b.authorize(identity!))).permissions.length).toBe(PERMISSIONS.length)
    for (const claims of [
      { sub: "user-2", email: "someone@example.com" },
      { sub: "user-3", email_verified: false },
      { sub: "user-4", email: undefined, email_verified: undefined }
    ]) {
      f.claims = claims
      expect(sessionOf(await login(b, f))).toBeUndefined()
    }
    f.claims = {}
    await run(
      applyPolicy(b.store, policy(owner.roles, [byEmail("owner", "owner@example.com", "https://accounts.example.com")]))
    )
    expect(sessionOf(await login(b, f))).toBeUndefined()
  })

  test("an invited person's first sign-in", async () => {
    const { b, f } = await vouching({ email: "friend@example.org", sub: "f" })
    await run(applyPolicy(b.store, chatAndBoss()))
    await run(inviteUser(b.store, "friend@example.org", ["chat"], f.url))
    expect(sessionOf(await login(b, f))).toBeDefined()
  })

  test("a sign-in the database cannot finish fails, with no session", async () => {
    const broken = async (b: Browser) => (await close(b.store), b)
    const oidc = await broken((await oidcBrowser()).b)
    expectSignInFailed(await quiet(oidc.establish({ issuer: "https://i", subject: "s", verifiedEmail: "" }, "owner")))
    const magic = await broken(browserFor(await testStore(), fetch, magicReg()))
    expectSignInFailed(await quiet(magic.completeMagicLink(form(MAGIC_CALLBACK_PATH, { token: "a".repeat(43) }))))
  })

  test("failed sign-ins are logged sparingly, then summed up", async () => {
    const { b, f } = await oidcBrowser()
    b.failedLog = new Sampler(3_600_000, 5)
    const log = capture()
    for (let i = 0; i < 12; i++) await login(b, f, (c) => (c.query["code"] = "bad"), log.runner)
    expect(log.events("auth.signin-failed").length).toBe(5)
    await log.runner(b.logHeldBack())
    await log.runner(b.logHeldBack())
    const summaries = log.events("auth.signin-failed-summary")
    expect(summaries.length).toBe(1)
    expect(summaries[0]).toContain(`"held_back":7`)
  })
})

describe("request rules", () => {
  const evil = { Origin: "https://evil.example.com" }
  const ui = { "X-Localbase-Ui": "1" }
  const same = { Origin: TEST_ORIGIN }
  test.each<[string, string, string, Record<string, string>, boolean, boolean]>([
    ["no markers", "GET", "lb.example.com", {}, false, true],
    ["the UI's marker", "GET", "lb.example.com", ui, true, true],
    ["the same origin", "GET", "lb.example.com", { ...ui, ...same, "Sec-Fetch-Site": "same-origin" }, true, true],
    ["another host", "GET", "other.example.com", ui, false, false],
    ["another origin", "GET", "lb.example.com", { ...ui, ...evil }, false, false],
    ["the same host over http", "GET", "lb.example.com", { ...ui, Origin: "http://lb.example.com" }, false, false],
    ["cross site", "GET", "lb.example.com", { ...ui, "Sec-Fetch-Site": "cross-site" }, false, false],
    ["same site, another origin", "GET", "lb.example.com", { ...ui, "Sec-Fetch-Site": "same-site" }, false, false],
    ["a change with no origin", "POST", "lb.example.com", ui, false, false],
    ["a change from the UI", "POST", "lb.example.com", { ...ui, ...same }, true, false],
    ["a change from another origin", "POST", "lb.example.com", { ...ui, ...evil }, false, false]
  ])("%s: %s %s", async (_, method, host, headers, api, stream) => {
    const r = { ...request(method, "/app/api/v1/models", headers), host }
    const b = browserFor(await testStore(), fetch, magicReg())
    expect([b.sameOrigin(r), b.sameOriginStream(r)]).toEqual([api, stream])
    const off = new Browser(b.store, tempDir(), undefined)
    expect([off.sameOrigin(r), off.sameOriginStream(r)]).toEqual([false, false])
  })
})

describe("sign-in pages", () => {
  test("allow no inline styles or unlisted scripts, and link this Browser's stylesheet", async () => {
    const f = new FakeIdP()
    const b = browserFor(await testStore(), f.fetch, f.registration("one"), f.registration("two"))
    b.stylesheet = "/app/assets/app.css?v=aaaaaaaaaaaa"
    const pages = {
      chooser: await quiet(b.startLogin(get("/app/login?switch=1"))),
      unknown: await quiet(b.startLogin(request("GET", "/app/login?provider=nope", { Accept: "text/html" }))),
      magic: b.magicLinkPage()
    }
    const bodies: Record<string, string> = {}
    for (const [name, resp] of Object.entries(pages)) {
      const csp = resp.headers.get("Content-Security-Policy") ?? ""
      for (const want of ["default-src 'none'", "style-src 'self'", "base-uri 'none'"])
        expect([name, csp]).toEqual([name, expect.stringContaining(want)])
      expect(csp).not.toMatch(/unsafe-(inline|eval)/)
      const body = (bodies[name] = await resp.text())
      expect(body).not.toMatch(/<style| style="/)
      expect(body).toContain(`<link rel="stylesheet" href="${b.stylesheet}">`)
      const script = /<script>([\s\S]*?)<\/script>/.exec(body)?.[1]
      if (script !== undefined)
        expect(csp).toContain(`script-src 'sha256-${crypto.createHash("sha256").update(script).digest("base64")}'`)
    }
    expect(bodies["chooser"]).toContain("/app/login?provider=one&switch=1")
    expect(bodies["magic"]).toContain("history.replaceState")
    expect(pages.magic.headers.get("Cache-Control")).toBe("no-store")
  })
})
