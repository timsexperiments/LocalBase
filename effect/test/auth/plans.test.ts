// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/auth/email_plans_test.go, policy_plans_test.go and user_plans_test.go. */
import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { registration, type Registration } from "../../src/auth/access.ts"
import { PERMISSIONS } from "../../src/auth/auth.ts"
import type { Identity } from "../../src/auth/decision.ts"
import { type EmailConfig, saveEmail } from "../../src/auth/email.ts"
import { checkDisableEmail, emailChanged, requireEmail, testEmail } from "../../src/auth/emailPlans.ts"
import { binding, type Binding, normalizePolicy, type Policy, starterPolicy } from "../../src/auth/policy.ts"
import { preparePolicy, testPolicy } from "../../src/auth/policyPlans.ts"
import { applyPolicy } from "../../src/auth/policyStore.ts"
import { invitation, invitationSignIn } from "../../src/auth/userPlans.ts"
import { run, tempDir } from "../store/helpers.ts"
import { attempt, cloudflare, oidcReg, planDirect, setup, TEST_ORIGIN, testStore } from "./helpers.ts"

setup()

describe("email plans", () => {
  const magic = registration({ kind: "magic-link", id: "email", name: "Email" })
  for (const [name, access, want] of [
    ["browser access off", undefined, "none"],
    ["Cloudflare", cloudflare(), "none"],
    ["no magic link", planDirect([], oidcReg("a")), "none"],
    ["a magic link", planDirect([], oidcReg("a"), magic), "EmailInUseError"]
  ] as const)
    test(`checkDisableEmail: ${name}`, () => {
      expect(checkDisableEmail(access)?._tag ?? "none").toBe(want)
    })

  const base = (): EmailConfig => ({
    host: "smtp.example.com",
    port: 587,
    security: "starttls",
    authentication: { kind: "password", username: "user", password: "one" },
    from: "sender@example.com"
  })
  const cases: Array<[string, EmailConfig | undefined, EmailConfig | undefined, boolean]> = [
    ["both off", undefined, undefined, false],
    ["turned on", undefined, base(), true],
    ["turned off", base(), undefined, true],
    ["the same", base(), base(), false],
    ["the port", base(), { ...base(), port: 465 }, true],
    ["the password", base(), { ...base(), authentication: { ...base().authentication, password: "two" } }, true],
    ["no authentication", base(), { ...base(), authentication: { kind: "none", username: "", password: "" } }, true],
    ["the sender differs in case", base(), { ...base(), from: "Sender@example.com" }, true],
    ["the host differs in case", base(), { ...base(), host: "SMTP.example.com" }, true]
  ]
  for (const [name, current, next, want] of cases)
    test(`emailChanged compares exactly: ${name}`, () => {
      expect(emailChanged(current, next)).toBe(want)
      expect(emailChanged(next, current)).toBe(want)
    })

  test("requireEmail", async () => {
    const dir = tempDir()
    const none = await attempt(requireEmail(dir))
    expect(none.ok ? "ok" : none.error._tag).toBe("EmailNotConfiguredError")
    fs.writeFileSync(join(dir, "email-delivery.json"), "{", { mode: 0o600 })
    const bad = await attempt(requireEmail(dir))
    expect(bad.ok ? "ok" : [bad.error._tag, bad.error.message]).toEqual([
      "EmailLoadError",
      "Invalid email-delivery.json. Configure email delivery again with the LocalBase CLI."
    ])
    const cfg: EmailConfig = {
      host: "smtp.example.com",
      port: 587,
      security: "starttls",
      authentication: { kind: "none", username: "", password: "" },
      from: "sender@example.com"
    }
    await run(saveEmail(dir, cfg))
    expect(emailChanged(await run(requireEmail(dir)), cfg)).toBe(false)
  })

  test("the test email says what it said", () => {
    expect(testEmail()).toEqual(["LocalBase email delivery test", "LocalBase successfully sent this test email."])
  })
})

const oidcAt = (id: string, issuer: string): Registration => ({ ...oidcReg(id), issuer })

describe("policy plans", () => {
  const a = "https://a.example.com"
  const b = "https://b.example.com"
  const c = "https://c.example.com"
  const one = planDirect([], oidcAt("a", a))
  const two = planDirect([], oidcAt("a", a), oidcAt("b", b))
  const email = (addr: string, issuer: string): Binding =>
    binding({ kind: "email", role: "admin", email: addr, issuer })
  const policyWith = (...bindings: Array<Binding>): Policy => {
    const p: Policy = {
      roles: [{ name: "admin", description: "Admin", permissions: ["access:manage"] }],
      bindings,
      defaultRole: undefined
    }
    if (normalizePolicy(p) !== undefined) throw new Error("invalid")
    return p
  }
  const cases: Array<
    [
      string,
      Policy,
      ReturnType<typeof planDirect> | undefined,
      Policy | undefined,
      Identity | undefined,
      string,
      string
    ]
  > = [
    [
      "no provider",
      policyWith(email("o@example.com", "")),
      undefined,
      undefined,
      undefined,
      "no browser identity provider is configured",
      ""
    ],
    ["one provider names it", policyWith(email("o@example.com", "")), one, undefined, undefined, "", a],
    ["several, none named", policyWith(email("o@example.com", "")), two, undefined, undefined, "issuer-required", ""],
    [
      "several, the caller's own address",
      policyWith(email("o@example.com", "")),
      two,
      undefined,
      { issuer: b, subject: "s", verifiedEmail: "o@example.com" },
      "",
      b
    ],
    [
      "a new binding on an unknown provider",
      policyWith(email("o@example.com", c)),
      two,
      undefined,
      undefined,
      "issuer-unknown",
      c
    ],
    [
      "the same binding, already stored",
      policyWith(email("o@example.com", c)),
      two,
      policyWith(email("o@example.com", c)),
      undefined,
      "",
      c
    ],
    [
      "Cloudflare names its team",
      policyWith(email("o@example.com", "")),
      cloudflare(),
      undefined,
      undefined,
      "",
      "https://team.cloudflareaccess.com"
    ]
  ]
  for (const [name, p, cfg, existing, caller, want, issuer] of cases)
    test(`preparePolicy: ${name}`, () => {
      const err = preparePolicy(p, cfg, existing, caller)
      const got = err === undefined ? "" : err._tag === "AccessError" ? err.code : err.message
      expect(got).toBe(want)
      if (want === "") expect(p.bindings[0]!.issuer).toBe(issuer)
    })

  test("testPolicy", async () => {
    const st = await testStore()
    const cfg = planDirect(["models:read"], oidcAt("a", a))
    const owner: Identity = { issuer: a, subject: "s", verifiedEmail: "owner@example.com" }
    const none = await attempt(testPolicy(st, undefined, owner))
    expect(none.ok ? "ok" : none.error._tag).toBe("ProviderNotConfiguredError")
    expect(await run(testPolicy(st, cfg, owner))).toEqual({
      decision: { matchedRoles: [], permissions: ["models:read"] },
      policyConfigured: false
    })
    await run(applyPolicy(st, starterPolicy("owner@example.com", a)))
    const starter = await run(testPolicy(st, cfg, owner))
    expect(starter.policyConfigured).toBe(true)
    expect(starter.decision.matchedRoles).toEqual(["admin"])
    expect(starter.decision.permissions.length).toBe(PERMISSIONS.length)
    const other = await run(testPolicy(st, cfg, { issuer: a, subject: "x", verifiedEmail: "else@example.com" }))
    expect([other.policyConfigured, other.decision.matchedRoles, other.decision.permissions]).toEqual([true, [], []])
  })
})

describe("user plans", () => {
  test("an invitation says what it said", () => {
    const signIn = "https://lb.example.com/app/login"
    expect(invitation(signIn)).toEqual([
      "You were invited to LocalBase",
      "You were invited to LocalBase. Sign in here:\n\n" + signIn
    ])
    expect(invitationSignIn(planDirect([], oidcReg("a")))).toBe(TEST_ORIGIN + "/app/login")
  })
})
