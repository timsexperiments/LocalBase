// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Changes to browser access, email delivery and the policy, planned before anything is written. */
import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { type BrowserAccess, DEFAULT_BROWSER_PERMISSIONS, parseAccess } from "../../src/auth/access.ts"
import {
  accessChanged,
  checkMagicLink,
  planCloudflare,
  planRegistration,
  planRemoveRegistration
} from "../../src/auth/accessPlans.ts"
import { PERMISSIONS } from "../../src/auth/auth.ts"
import type { Identity } from "../../src/auth/decision.ts"
import { type EmailConfig, parseEmail, saveEmail } from "../../src/auth/email.ts"
import { checkDisableEmail, emailChanged, requireEmail } from "../../src/auth/emailPlans.ts"
import { openSignIn } from "../../src/auth/issuers.ts"
import { publicKey, validScopes } from "../../src/auth/keys.ts"
import { normalizePolicy, type Policy, starterPolicy, validEmail } from "../../src/auth/policy.ts"
import { preparePolicy, testPolicy } from "../../src/auth/policyPlans.ts"
import { applyPolicy } from "../../src/auth/policyStore.ts"
import { sameAddress } from "../../src/auth/web.ts"
import { run, tempDir } from "../store/helpers.ts"
import {
  byEmail,
  cloudflare,
  direct,
  identity,
  magicReg,
  oidcReg,
  outcome,
  policy,
  role,
  setup,
  TEST_ORIGIN,
  testStore
} from "./helpers.ts"

setup()

const read = "models:read"
const chat = "inference:chat"
const a = oidcReg("a")
const b = oidcReg("b")

/** What a plan leaves, or the tag and message of its refusal. */
const planned = <A, E extends { readonly _tag: string; readonly message: string }>(r: Result.Result<A, E>) =>
  Result.isFailure(r) ? `${r.failure._tag}: ${r.failure.message}` : r.success

describe("browser access", () => {
  const withSecret = (clientSecret: string) => ({
    ...a,
    clientAuthentication: { kind: "client-secret-basic", clientSecret }
  })
  test.each<[string, BrowserAccess | undefined, BrowserAccess | undefined, boolean]>([
    ["both off", undefined, undefined, false],
    ["turned on", undefined, direct([], a), true],
    ["another order", direct([read, chat], a, b), direct([chat, read, read], b, a), false],
    ["a permission added", direct([read], a), direct([read, chat], a), true],
    ["a registration added", direct([], a), direct([], a, b), true],
    ["another client secret", direct([], withSecret("one")), direct([], withSecret("two")), true],
    ["Cloudflare for direct", cloudflare(), direct([], a), true]
  ])("%s: changed %p", (_, current, next, want) => {
    const before = JSON.stringify([current, next])
    expect([accessChanged(current, next), accessChanged(next, current)]).toEqual([want, want])
    expect(JSON.stringify([current, next])).toBe(before)
  })

  const team = "team.cloudflareaccess.com"
  const renamed = { ...a, name: "Renamed" }
  test.each<[string, () => unknown, unknown]>([
    [
      "Cloudflare replaces direct sign-in, its permissions in order",
      () => planned(planCloudflare(direct([], a), team, "aud", TEST_ORIGIN, [read, chat, read])),
      { next: cloudflare([chat, read]), changed: true }
    ],
    [
      "Cloudflare again changes nothing",
      () => planned(planCloudflare(cloudflare([read]), team, "aud", TEST_ORIGIN, [read])),
      { next: cloudflare([read]), changed: false }
    ],
    [
      "a bad team domain",
      () => planned(planCloudflare(undefined, "Bad", "aud", TEST_ORIGIN, [])),
      expect.stringContaining("ValidationError: provider: ")
    ],
    [
      "an origin that is not HTTPS",
      () => planned(planCloudflare(undefined, team, "aud", "http://x", [])),
      expect.stringContaining("ValidationError: origin: ")
    ],
    [
      "an unknown permission",
      () => planned(planCloudflare(undefined, team, "aud", TEST_ORIGIN, ["bogus"])),
      "ValidationError: permissions: unknown permission bogus"
    ],
    [
      "a provider replaces Cloudflare",
      () => planned(planRegistration(cloudflare(), a, TEST_ORIGIN, [])),
      { next: direct([], a), changed: true }
    ],
    [
      "a provider replaces the one with its id",
      () => planned(planRegistration(direct([], b, a), renamed, TEST_ORIGIN, [])),
      { next: direct([], renamed, b), changed: true }
    ],
    [
      "a second magic link",
      () => planned(planRegistration(direct([], magicReg()), magicReg("email2"), TEST_ORIGIN, [])),
      "ValidationError: Only one magic-link registration may be configured."
    ],
    [
      "an issuer that is not HTTPS",
      () => planned(planRegistration(undefined, { ...a, issuer: "http://id.example.com" }, TEST_ORIGIN, [])),
      expect.stringContaining("ValidationError: Expected an HTTPS OIDC issuer")
    ],
    [
      "removing one of several",
      () => planned(planRemoveRegistration(direct([read], a, b), "a")),
      { next: direct([read], b), disable: false }
    ],
    [
      "removing the last turns access off",
      () => planned(planRemoveRegistration(direct([], a), "a")),
      { next: undefined, disable: true }
    ],
    ...[undefined, cloudflare(), direct([], a)].map((current): [string, () => unknown, unknown] => [
      `removing what ${current?.provider.kind ?? "no access"} does not have`,
      () => planned(planRemoveRegistration(current, "b")),
      "RegistrationNotFoundError: registration not found"
    ])
  ])("%s", (_, plan, want) => {
    expect(plan()).toEqual(want)
  })

  const member = policy([role("chat", chat)], [], "chat")
  test.each<[string, BrowserAccess | undefined, Policy | undefined, string]>([
    ["no provider", undefined, member, ""],
    ["a default role", direct([], a), member, "through Provider a gets: inference:chat."],
    ["several providers", direct([], a, b, magicReg()), member, "through Provider a, Provider b or Email gets"],
    ["Cloudflare", cloudflare(), member, "through Cloudflare Access gets"],
    ["a policy with no default", direct([read], a), policy(member.roles), ""],
    ["a default role that allows nothing", direct([], a), policy([role("chat")], [], "chat"), ""],
    ["no policy, permissions set", direct([chat, read], a), undefined, "gets: inference:chat, models:read."],
    ["no policy, none set", direct([], a), undefined, ""]
  ])("what anyone who signs in gets, with %s", (_, access, p, want) => {
    const got = openSignIn(access, p)
    if (want === "") expect(got).toBe("")
    else expect(got).toContain(want)
  })
})

describe("email delivery", () => {
  const smtp: EmailConfig = {
    host: "smtp.example.com",
    port: 587,
    security: "starttls",
    authentication: { kind: "password", username: "user", password: "one" },
    from: "sender@example.com"
  }
  test.each<[string, EmailConfig | undefined, boolean]>([
    ["the same", { ...smtp }, false],
    ["turned off", undefined, true],
    ["another password", { ...smtp, authentication: { ...smtp.authentication, password: "two" } }, true],
    ["the sender in another case", { ...smtp, from: "Sender@example.com" }, true]
  ])("%s: changed %p", (_, next, want) => {
    expect([emailChanged(smtp, next), emailChanged(next, smtp)]).toEqual([want, want])
  })

  test("is required to be configured and readable", async () => {
    const dir = tempDir()
    expect(await outcome(requireEmail(dir))).toBe("EmailNotConfiguredError")
    fs.writeFileSync(join(dir, "email-delivery.json"), "{", { mode: 0o600 })
    expect(await outcome(requireEmail(dir))).toBe("EmailLoadError")
    await run(saveEmail(dir, smtp))
    expect(await run(requireEmail(dir))).toEqual(smtp)
  })

  test.each<[string, BrowserAccess | undefined, string | undefined]>([
    ["access off", undefined, undefined],
    ["no magic link", direct([], a), undefined],
    ["a magic link", direct([], a, magicReg()), "EmailInUseError"]
  ])("can be turned off with %s: %p", (_, access, want) => {
    expect(checkDisableEmail(access)?._tag).toBe(want as "EmailInUseError")
  })

  test.each<[string, BrowserAccess | undefined, EmailConfig | undefined, string]>([
    ["no email delivery", undefined, undefined, "EmailNotConfiguredError"],
    ["another magic link", direct([], magicReg("other")), smtp, "MagicLinkExistsError"],
    ["the same magic link", direct([], magicReg()), smtp, "ok"],
    ["Cloudflare", cloudflare(), smtp, "ok"]
  ])("a magic link with %s: %s", (_, access, email, want) => {
    expect(checkMagicLink(access, email, "email")?._tag ?? "ok").toBe(want as "MagicLinkExistsError")
  })

  test.each([parseEmail, parseAccess])("a file with anything after its document is refused", (parse) => {
    for (const text of ['{"host":"smtp.example.com","port":587} trailing', "null\n}", "{"])
      expect(parse(text)).toBeUndefined()
  })
})

describe("the policy", () => {
  const A = "https://a.example.com"
  const C = "https://c.example.com"
  const two = direct([], oidcReg("a", A), b)
  const bound = (issuer: string) =>
    policy([role("admin", "access:manage")], [byEmail("admin", "o@example.com", issuer)])
  const me = identity(A, "s", "o@example.com")
  test.each<[string, Policy, BrowserAccess | undefined, Policy | undefined, Identity | undefined, string]>([
    ["one provider names it", bound(""), direct([], oidcReg("a", A)), undefined, undefined, A],
    ["Cloudflare names its team", bound(""), cloudflare(), undefined, undefined, "https://team.cloudflareaccess.com"],
    ["the caller's own address names theirs", bound(""), two, undefined, me, A],
    ["several, none named", bound(""), two, undefined, undefined, "issuer-required"],
    ["a new binding on an unknown provider", bound(C), two, undefined, undefined, "issuer-unknown"],
    ["the same binding, already stored", bound(C), two, bound(C), undefined, C]
  ])("%s", (_, p, access, stored, caller, want) => {
    const err = preparePolicy(p, access, stored, caller)
    expect(err === undefined ? p.bindings[0]!.issuer : "code" in err ? err.code : err._tag).toBe(want)
  })

  test("binding an address needs a provider", () => {
    expect(preparePolicy(bound(""), undefined, undefined, undefined)?._tag).toBe("ProviderNotConfiguredError")
  })

  test("a new install lets nobody in; the starter policy makes one address its admin", async () => {
    expect(DEFAULT_BROWSER_PERMISSIONS).toEqual([])
    const starter = starterPolicy("Owner@Example.com", A)
    expect([normalizePolicy(starter), starter.defaultRole]).toEqual([undefined, undefined])
    const st = await testStore()
    const access = direct([read], oidcReg("a", A))
    const permissions = async (email: string) => {
      const got = await run(testPolicy(st, access, identity(A, "s", email)))
      return [got.policyConfigured, got.decision.permissions]
    }
    expect(await permissions("owner@example.com")).toEqual([false, [read]])
    await run(applyPolicy(st, starter))
    expect(await permissions("owner@example.com")).toEqual([true, [...PERMISSIONS]])
    expect(await permissions("else@example.com")).toEqual([true, []])
    expect(await outcome(testPolicy(st, undefined, me))).toBe("ProviderNotConfiguredError")
  })
})

describe("API keys", () => {
  test("are shown without their hash", () => {
    const key = {
      id: "key_1",
      name: "n",
      prefix: "lb_abc",
      keyHash: "secret-hash",
      scopes: [read],
      createdAt: "c",
      lastRotatedAt: "r",
      expiresAt: "2026-01-02T00:00:00.000Z",
      revokedAt: undefined
    }
    const { keyHash: _hash, revokedAt: _revoked, ...shown } = key
    expect(publicKey(key)).toEqual(shown)
  })

  test("take only known permissions, once each, in order", () => {
    expect(validScopes(["keys:read", chat, "keys:read"])).toEqual([chat, "keys:read"])
    expect(validScopes(["keys:read", "keys:everything"])).toBeUndefined()
  })
})

describe("addresses", () => {
  test.each([
    ["a@[foo]", ""],
    ["a@[]", ""],
    ["a@[IPv6:::1]", ""],
    ["a@[01.2.3.4]", ""],
    ["a@[fe80::1%en0]", ""],
    ["a@[1.2.3.4]", "a@[1.2.3.4]"],
    ["A@[::FFFF:1.2.3.4]", "a@[::ffff:1.2.3.4]"],
    ["AÉ@X.com", "aÉ@x.com"],
    ["\u0130@x.com", "\u0130@x.com"],
    // The Kelvin sign, which is not a K.
    ["\u212A@x.com", "\u212A@x.com"]
  ])("%p is bound as %p", (address, want) => {
    expect(validEmail(address)).toBe(want)
  })

  test.each([
    ["Bob@X.com", "bob@x.com", true],
    ["é@x.com", "é@X.com", true],
    ["\u017F", "S", false],
    ["\u212A", "k", false],
    ["\u0130", "i", false],
    ["a", "ab", false]
  ])("%p and %p are the same address: %p", (x, y, want) => {
    expect(sameAddress(x, y)).toBe(want)
  })
})
