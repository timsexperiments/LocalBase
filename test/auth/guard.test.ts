// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The rules that stop a change from locking everyone out, or giving more than the caller holds. */
import { describe, expect, test } from "bun:test"
import type { APIKey } from "../../src/store/keys.ts"
import {
  activeKey,
  ERR_LAST_MANAGER,
  ERR_SELF_KEY,
  ERR_SELF_LOCKOUT,
  Guard,
  guardUser,
  loadGuard
} from "../../src/auth/guard.ts"
import type { AccessError, Policy } from "../../src/auth/policy.ts"
import { inviteUser, removeUser, setUserStatus } from "../../src/auth/users.ts"
import { run } from "../store/helpers.ts"
import {
  byDomain,
  byEmail,
  bySubject,
  chatAndBoss,
  direct,
  identity,
  oidcReg,
  permissionsOf,
  policy,
  role,
  setup,
  storeWith
} from "./helpers.ts"

setup()

const A = "https://a.example.com"
const B = "https://b.example.com"
const MANAGE = "access:manage"

test.each([
  ["no default role", undefined],
  ["a default role that manages access", "boss"]
])("the guard agrees with sign-in about who manages access: %s", async (_, defaultRole) => {
  const st = await storeWith({
    ...chatAndBoss(
      byEmail("boss", "bound@example.com", A),
      byDomain("boss", "domain.example", A),
      bySubject("boss", A, "subject-bound"),
      byEmail("boss", "removed@example.com", A),
      byEmail("boss", "off@example.com", A)
    ),
    defaultRole
  })
  for (const email of ["invited@example.com", "removed@example.com", "off@example.com"])
    await run(inviteUser(st, email, ["boss"], A))
  await run(removeUser(st, "removed@example.com"))
  await run(setUserStatus(st, "off@example.com", "disabled"))
  const guard = await run(loadGuard(st, direct([], oidcReg("a", A), oidcReg("b", B))))
  const people = [
    ["bound", "bound@example.com"],
    ["domain", "x@domain.example"],
    ["subject-bound", ""],
    ["invited", "invited@example.com"],
    ["removed", "removed@example.com"],
    ["off", "off@example.com"],
    ["stranger", "stranger@example.org"],
    ["no address", ""]
  ] as const
  for (const [subject, email] of people)
    for (const issuer of [A, B]) {
      const id = identity(issuer, subject, email)
      expect([id, guard.canManage(id)]).toEqual([id, (await permissionsOf(st, id)).includes(MANAGE)])
    }
  expect(guard.canManage(identity("https://c.example.com", "bound", "bound@example.com"))).toBe(false)
})

const bossOnly = (...bindings: Policy["bindings"]) => policy([role("boss", MANAGE)], bindings)
const person = (more: Partial<Parameters<typeof guardUser>[0]>) => [
  guardUser({ email: "a@example.com", status: "active", ...more })
]
const bound = bossOnly(byEmail("boss", "a@example.com", A))

test.each<[string, Guard, boolean]>([
  ["a key, no providers", new Guard(undefined, [], [], [], ["k"]), true],
  ["everyone, through no provider", new Guard(undefined, [], [MANAGE], []), false],
  ["everyone, through a provider", new Guard(undefined, [], [MANAGE], [A]), true],
  ["a binding through a configured provider", new Guard(bound, [], [], [A]), true],
  ["a binding through a removed provider", new Guard(bound, [], [], [B]), false],
  ["a binding that names no provider", new Guard(bossOnly(byEmail("boss", "a@example.com")), [], [], [B]), false],
  ["a domain through a removed provider", new Guard(bossOnly(byDomain("boss", "example.com", A)), [], [], [B]), false],
  ["a subject of a removed provider", new Guard(bossOnly(bySubject("boss", A, "s")), [], [], [B]), false],
  ["a bound person who was removed", new Guard(bound, person({ status: "removed" }), [], [A]), false],
  ["a person with the role", new Guard(bossOnly(), person({ roles: ["boss"], issuer: A }), [], [A]), true],
  ["the same, provider removed", new Guard(bossOnly(), person({ roles: ["boss"], issuer: A }), [], [B]), false],
  [
    "a person linked by sign-in",
    new Guard(bossOnly(), person({ roles: ["boss"], identities: [[B, "s"]] }), [], [B]),
    true
  ]
])("someone can still manage access: %s", (_, guard, want) => {
  expect(guard.hasManager()).toBe(want)
})

const key = (more: Partial<APIKey> = {}): APIKey => ({
  id: "k",
  name: "k",
  prefix: "lb_",
  keyHash: "",
  scopes: [MANAGE],
  createdAt: "",
  lastRotatedAt: "",
  expiresAt: undefined,
  revokedAt: undefined,
  ...more
})
const at = (ms: number) => new Date(Date.now() + ms).toISOString()

test.each<[string, Partial<APIKey>, boolean]>([
  ["that never expires", {}, true],
  ["not yet expired", { expiresAt: at(60_000) }, true],
  ["expired", { expiresAt: at(-1000) }, false],
  ["with an expiry it cannot read", { expiresAt: "soon" }, false],
  ["revoked", { revokedAt: at(-1000), expiresAt: at(60_000) }, false]
])("an API key %s", (_, more, want) => {
  expect(activeKey(key(more))).toBe(want)
})

describe("lockouts", () => {
  const boss = identity(A, "boss", "a@example.com")
  const guard = (keys: Array<string> = []) => new Guard(bound, [], [], [A], keys)
  const unbind = (next: Guard) => void (next.policy = bossOnly())

  test("nobody can lock themselves out, or leave nobody able to manage access", () => {
    expect(guard(["k"]).checkChange(boss, unbind)).toBe(ERR_SELF_LOCKOUT)
    expect(guard().checkChange(undefined, unbind)).toBe(ERR_LAST_MANAGER)
    expect(guard(["k"]).checkChange(undefined, unbind)).toBeUndefined()
    expect(guard().checkChange(boss, () => {})).toBeUndefined()
  })

  test.each<[string, string, string, Array<string>, Array<string>, AccessError | undefined]>([
    ["revoking the last manager", "other", "revoke", [], ["k"], ERR_LAST_MANAGER],
    ["revoking one of two", "other", "revoke", [], ["k", "k2"], undefined],
    ["rotating its own key", "k", "rotate", [], ["k"], undefined],
    ["rotating the last manager's key", "other", "rotate", [], ["k"], ERR_LAST_MANAGER],
    ["taking the permission from its own key", "k", "set-scopes", [], ["k", "k2"], ERR_SELF_KEY],
    ["keeping the permission", "k", "set-scopes", [MANAGE], ["k"], undefined]
  ])("a key %s", (_, caller, action, scopes, managers, want) => {
    const alone = new Guard(undefined, [], [], [], managers)
    expect(alone.checkKeyChange(caller, key(), action, scopes)).toBe(want!)
  })
})

describe("nobody grants more than they hold", () => {
  const roles = [role("boss", MANAGE), role("chat", "inference:chat")]
  const current = policy(roles, [byEmail("boss", "a@example.com", A)])
  const guard = new Guard(
    current,
    [
      guardUser({ email: "boss@example.com", status: "active", roles: ["boss"] }),
      guardUser({ email: "c@example.com", status: "active", roles: ["chat"] })
    ],
    [],
    [A]
  )
  const chat = ["inference:chat"]
  const all = [...chat, MANAGE]
  test.each<[string, (holds: Array<string>) => unknown]>([
    ["giving a wider role", (holds) => guard.checkGrantRoles(holds, ["boss"])],
    ["acting on a wider person", (holds) => guard.checkUser(holds, "boss@example.com")],
    ["changing sign-in", (holds) => guard.checkSignInChange(holds, [])],
    ["clearing the policy", (holds) => guard.checkPolicyChange(holds, undefined)],
    [
      "binding a wider role",
      (holds) =>
        guard.checkPolicyChange(holds, policy(roles, [...current.bindings, byEmail("boss", "c@example.com", A)]))
    ],
    [
      "widening a role",
      (holds) => guard.checkPolicyChange(holds, policy([roles[0]!, role("chat", ...all)], current.bindings))
    ],
    ["making a wider role the default", (holds) => guard.checkPolicyChange(holds, { ...current, defaultRole: "boss" })]
  ])("%s", (_, check) => {
    expect(check(chat)).toBeDefined()
    expect(check(all)).toBeUndefined()
  })

  test("what stays the same needs nothing", () => {
    expect(guard.checkGrantRoles(chat, ["chat"])).toBeUndefined()
    expect(guard.checkUser(chat, "c@example.com")).toBeUndefined()
    expect(guard.checkPolicyChange(chat, { ...current, defaultRole: "chat" })).toBeUndefined()
  })

  test("a new binding must name a configured provider; one already there may stay", () => {
    const stray = byEmail("chat", "x@example.com", B)
    expect(guard.checkBindingIssuers(policy(roles, [stray]))?.code).toBe("issuer-unknown")
    expect(new Guard(policy(roles, [stray]), [], [], [A]).checkBindingIssuers(policy(roles, [stray]))).toBeUndefined()
  })
})
