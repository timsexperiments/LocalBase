// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/auth/access_plans_test.go. */
import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import { type BrowserAccess, parseAccess, type Registration, registration } from "../../src/auth/access.ts"
import { cloudflare, oidcReg, planDirect, TEST_ORIGIN } from "./helpers.ts"
import {
  accessChanged,
  checkMagicLink,
  planCloudflare,
  planRegistration,
  planRemoveRegistration
} from "../../src/auth/accessPlans.ts"
import { canonical } from "../../src/auth/auth.ts"
import type { EmailConfig } from "../../src/auth/email.ts"

const parsed = (s: string): BrowserAccess => {
  const a = parseAccess(s)
  if (a === undefined) throw new Error("unparsable: " + s)
  return a
}

const renamed = (r: Registration, name: string): Registration => ({ ...r, name })
const withSecret = (secret: string): Registration => ({
  ...oidcReg("a"),
  clientAuthentication: { kind: "client-secret-basic", clientSecret: secret }
})

describe("access plans", () => {
  const read = "models:read"
  const chat = "inference:chat"
  const github = (space: string) =>
    `{"provider":{"kind":"direct","registrations":[{"kind":"github-oauth","id":"gh","name":"GitHub",` +
    space +
    `"clientId":"c","clientSecret":"s"}]},"origin":"https://lb.example.com","permissions":[]}`
  const cases: Array<[string, BrowserAccess | undefined, BrowserAccess | undefined, boolean]> = [
    ["both off", undefined, undefined, false],
    ["turned on", undefined, planDirect([], oidcReg("a")), true],
    ["turned off", planDirect([], oidcReg("a")), undefined, true],
    ["the same", planDirect([read], oidcReg("a")), planDirect([read], oidcReg("a")), false],
    [
      "permissions in another order",
      planDirect([read, chat], oidcReg("a")),
      planDirect([chat, read], oidcReg("a")),
      false
    ],
    ["a permission repeated", planDirect([read], oidcReg("a")), planDirect([read, read], oidcReg("a")), false],
    ["a permission added", planDirect([read], oidcReg("a")), planDirect([read, chat], oidcReg("a")), true],
    [
      "registrations in another order",
      planDirect([], oidcReg("a"), oidcReg("b")),
      planDirect([], oidcReg("b"), oidcReg("a")),
      false
    ],
    ["a registration added", planDirect([], oidcReg("a")), planDirect([], oidcReg("a"), oidcReg("b")), true],
    [
      "the origin differs in case",
      planDirect([], oidcReg("a")),
      { ...planDirect([], oidcReg("a")), origin: "https://LB.example.com" },
      true
    ],
    ["a name differs in case", planDirect([], oidcReg("a")), planDirect([], renamed(oidcReg("a"), "PROVIDER a")), true],
    ["a client secret differs", planDirect([], withSecret("one")), planDirect([], withSecret("two")), true],
    ["Cloudflare for direct", cloudflare([]), planDirect([], oidcReg("a")), true],
    ["a GitHub registration spaced differently", parsed(github("")), parsed(github("\n  ")), false]
  ]
  for (const [name, current, next, want] of cases)
    test(`accessChanged compares the saved form: ${name}`, () => {
      expect(accessChanged(current, next)).toBe(want)
      expect(accessChanged(next, current)).toBe(want)
    })

  test("accessChanged changes nothing", () => {
    const a = planDirect([read, chat, read], oidcReg("b"), oidcReg("a"))
    const before = JSON.stringify(a)
    accessChanged(a, planDirect([chat], oidcReg("a")))
    expect(JSON.stringify(a)).toBe(before)
  })

  test("planCloudflare plans the provider with canonical permissions", () => {
    const r = Result.getOrThrow(
      planCloudflare(planDirect([], oidcReg("a")), "team.cloudflareaccess.com", "aud", TEST_ORIGIN, [read, chat, read])
    )
    expect(r.changed).toBe(true)
    expect(r.next).toEqual(cloudflare(canonical([chat, read])))
  })

  test("planCloudflare: the same again is no change", () => {
    const r = Result.getOrThrow(
      planCloudflare(cloudflare([read]), "team.cloudflareaccess.com", "aud", TEST_ORIGIN, [read])
    )
    expect(r.changed).toBe(false)
  })

  for (const [name, team, origin, perms, want] of [
    ["a bad team domain", "Bad", TEST_ORIGIN, [], "provider: invalid Cloudflare Access settings"],
    [
      "a bad origin",
      "team.cloudflareaccess.com",
      "http://x",
      [],
      "origin: Expected an exact HTTPS origin without path, credentials, or trailing slash."
    ],
    [
      "an unknown permission",
      "team.cloudflareaccess.com",
      TEST_ORIGIN,
      ["bogus"],
      "permissions: unknown permission bogus"
    ]
  ] as const)
    test(`planCloudflare refuses ${name}`, () => {
      const r = planCloudflare(undefined, team, "aud", origin, perms)
      expect(Result.isFailure(r) ? [r.failure._tag, r.failure.message] : "planned").toEqual(["ValidationError", want])
    })

  test("planRegistration replaces Cloudflare", () => {
    const r = Result.getOrThrow(planRegistration(cloudflare([]), oidcReg("a"), TEST_ORIGIN, []))
    expect(r.changed).toBe(true)
    expect(r.next).toEqual(planDirect([], oidcReg("a")))
  })

  test("planRegistration replaces the one with its id and keeps id order", () => {
    const current = planDirect([], oidcReg("c"), oidcReg("a"))
    const replacement = renamed(oidcReg("a"), "Renamed")
    const r = Result.getOrThrow(planRegistration(current, replacement, TEST_ORIGIN, []))
    expect(r.changed).toBe(true)
    expect(r.next).toEqual(planDirect([], replacement, oidcReg("c")))
    expect(current).toEqual(planDirect([], oidcReg("c"), oidcReg("a")))
  })

  test("planRegistration: the same again is no change", () => {
    const r = Result.getOrThrow(planRegistration(planDirect([read], oidcReg("a")), oidcReg("a"), TEST_ORIGIN, [read]))
    expect(r.changed).toBe(false)
  })

  test("planRegistration refuses a second magic link", () => {
    const current = planDirect([], registration({ kind: "magic-link", id: "email", name: "Email" }))
    const r = planRegistration(
      current,
      registration({ kind: "magic-link", id: "email2", name: "Email" }),
      TEST_ORIGIN,
      []
    )
    expect(Result.isFailure(r) ? r.failure.message : "planned").toBe(
      "Only one magic-link registration may be configured."
    )
  })

  test("planRegistration refuses an invalid registration", () => {
    const r = planRegistration(undefined, { ...oidcReg("a"), issuer: "http://id.example.com" }, TEST_ORIGIN, [])
    expect(Result.isFailure(r) ? r.failure.message : "planned").toBe(
      "Expected an HTTPS OIDC issuer without credentials, query, or fragment."
    )
  })

  const email: EmailConfig = {
    host: "",
    port: 0,
    security: "",
    from: "",
    authentication: { kind: "none", username: "", password: "" }
  }
  const magic = (id: string) => registration({ kind: "magic-link", id, name: "Email" })
  for (const [name, current, mail, want] of [
    ["no email delivery", undefined, undefined, "EmailNotConfiguredError"],
    ["no email delivery, and another magic link", planDirect([], magic("other")), undefined, "EmailNotConfiguredError"],
    ["another magic link", planDirect([], oidcReg("a"), magic("other")), email, "MagicLinkExistsError other"],
    ["the same magic link again", planDirect([], magic("email")), email, "none"],
    ["none yet", planDirect([], oidcReg("a")), email, "none"],
    ["Cloudflare", cloudflare([]), email, "none"],
    ["browser access off", undefined, email, "none"]
  ] as const)
    test(`checkMagicLink: ${name}`, () => {
      const err = checkMagicLink(current, mail, "email")
      const got = err === undefined ? "none" : err._tag === "MagicLinkExistsError" ? `${err._tag} ${err.id}` : err._tag
      expect(got).toBe(want)
    })

  for (const [name, current] of [
    ["browser access off", undefined],
    ["Cloudflare", cloudflare([])],
    ["another id", planDirect([], oidcReg("a"))]
  ] as const)
    test(`planRemoveRegistration: not found: ${name}`, () => {
      const r = planRemoveRegistration(current, "b")
      expect(Result.isFailure(r) ? r.failure._tag : "planned").toBe("RegistrationNotFoundError")
    })

  test("planRemoveRegistration: the last one disables", () => {
    expect(Result.getOrThrow(planRemoveRegistration(planDirect([], oidcReg("a")), "a"))).toEqual({
      next: undefined,
      disable: true
    })
  })

  test("planRemoveRegistration: one of several", () => {
    const current = planDirect([read], oidcReg("a"), oidcReg("b"))
    const r = Result.getOrThrow(planRemoveRegistration(current, "a"))
    expect(r).toEqual({ next: planDirect([read], oidcReg("b")), disable: false })
    expect(current.provider.registrations.map((x) => x.id)).toEqual(["a", "b"])
  })
})
