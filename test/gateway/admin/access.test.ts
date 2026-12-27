// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Who may sign in and as what: nobody hands out more than they hold, and somebody can always manage access. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { disableAccess } from "../../../src/auth/access.ts"
import { PERMISSIONS } from "../../../src/auth/auth.ts"
import { POLICY_LOCKOUT_MESSAGE } from "../../../src/auth/policy.ts"
import { revokeAPIKey, setAPIKeyScopes } from "../../../src/store/keys.ts"
import { cases, type Gateway, newGateway, person } from "../gatewaytest.ts"
import {
  access,
  ACCESS,
  ADMIN_ROLE,
  applyPolicy,
  ask,
  bindDomain,
  bindEmail,
  type Body,
  CHAT_ROLE,
  cloudflare,
  emailDelivery,
  HOST,
  keyPrincipal,
  oidc,
  outcome,
  post,
  role,
  type Step
} from "./admin.ts"

const EXCEEDS = "403 exceeds_caller_permissions"
const LOCKS_OUT = "409 would_lock_out_admins"

const user = (action: string, email: string, roles?: ReadonlyArray<string>, issuer?: string) => ({
  action,
  email,
  roles,
  issuer
})
const invite = (email: string, role: string, issuer?: string) => user("invite-user", email, [role], issuer)
const unregister = (registrationId: string) => ({ action: "remove-registration", registrationId })
const DISABLE = { action: "disable" }
const CLEAR = { action: "clear-policy" }

const OWNER_ROLE = role("owner", ...PERMISSIONS)
const ROLES = [OWNER_ROLE, CHAT_ROLE, ADMIN_ROLE]
const OWNER = bindEmail("owner", "owner@example.test")
const MINE = bindEmail("admin", "mine@example.test")
const withRole = (changed: { readonly name: string }) => ROLES.map((r) => (r.name === changed.name ? changed : r))

const change = (g: Gateway, ...steps: ReadonlyArray<Step>) => post(g, ACCESS, ...steps)

/** A provider, a policy, and an invited owner and chatter. */
const configured = async () => {
  const g = await newGateway()
  await change(
    g,
    [HOST, cloudflare("inference:chat"), "200"],
    [HOST, applyPolicy(ROLES, [OWNER]), "200"],
    [HOST, invite("wide@example.test", "owner"), "201"],
    [HOST, invite("small@example.test", "chat"), "201"]
  )
  return g
}

describe("a caller that manages access and holds nothing more can't", () => {
  cases<[string, Body]>(
    [
      ["bind a domain to a wider role", applyPolicy(ROLES, [OWNER, bindDomain("owner", "stranger.test")])],
      ["bind an email to a wider role", applyPolicy(ROLES, [OWNER, bindEmail("owner", "mine@example.test")])],
      [
        "bind a subject to a wider role",
        applyPolicy(ROLES, [
          OWNER,
          { kind: "subject", role: "owner", issuer: "https://idp.example.test", subject: "me" }
        ])
      ],
      ["make a wider role the default", applyPolicy(ROLES, [OWNER], "owner")],
      ["add to a role past itself", applyPolicy(withRole(role("chat", "inference:chat", "keys:manage")), [OWNER])],
      ["create a wider role", applyPolicy([...ROLES, role("mine", "keys:manage")], [OWNER])],
      ["remove a wider binding", applyPolicy(ROLES, [MINE])],
      ["narrow a wider role", applyPolicy(withRole(role("owner", "inference:chat")), [OWNER, MINE])],
      ["move a binding off a wider role", applyPolicy(ROLES, [bindEmail("admin", "owner@example.test")])],
      ["clear the policy", CLEAR],
      ["invite with a wider role", invite("mine@example.test", "owner")],
      ["give a person a wider role", user("replace-user-roles", "small@example.test", ["owner"])],
      ["re-role a wider person", user("replace-user-roles", "wide@example.test", ["admin"])],
      ["disable a wider person", user("disable-user", "wide@example.test")],
      ["enable a wider person", user("enable-user", "wide@example.test")],
      ["remove a wider person", user("remove-user", "wide@example.test")],
      ["register a provider", oidc("other", "https://idp.example.test", [])],
      ["replace the provider", cloudflare("inference:chat")],
      ["remove a registration", unregister("google")],
      ["turn off sign-in", DISABLE],
      ["point email delivery elsewhere", emailDelivery()],
      ["turn off email delivery", { action: "disable-email-delivery" }]
    ],
    async (_, body) => {
      const g = await configured()
      const before = await access(g)
      await change(g, [await g.key("access:manage", "access:read"), body, EXCEEDS])
      expect(await access(g)).toEqual(before)
      expect(fs.existsSync(join(g.root.dir, "email-delivery.json"))).toBe(false)
    }
  )
})

test("within what it holds, a caller changes access freely", async () => {
  const g = await configured()
  const delegate = await g.key("access:manage", "access:read", "inference:chat")
  const mine = [OWNER, bindEmail("chat", "mine@example.test")]
  const small = (action: string, roles?: Array<string>) => user(action, "small@example.test", roles)
  await change(
    g,
    [delegate, applyPolicy(ROLES, mine), "200"],
    [delegate, applyPolicy([...ROLES, role("mine", "inference:chat")], mine, "chat"), "200"],
    [delegate, applyPolicy(withRole(role("chat", "access:read")), mine), "200"],
    [delegate, applyPolicy(ROLES, mine), "200"],
    [delegate, invite("new@example.test", "chat"), "201"],
    [delegate, small("replace-user-roles", ["chat", "admin"]), "200"],
    [delegate, small("disable-user"), "200"],
    [delegate, small("enable-user"), "200"],
    [delegate, small("remove-user"), "200"],
    [delegate, user("disable-user", "nobody@example.test"), "404 managed_user_not_found"],
    [delegate, invite("x@example.test", "missing"), "400 role_not_found"]
  )
})

test("a person counts for every role they get, however they get it", async () => {
  const g = await configured()
  const delegate = await g.key("access:manage", "access:read", "inference:chat")
  const disable = user("disable-user", "small@example.test")
  for (const wider of [bindEmail("owner", "small@example.test"), bindDomain("owner", "example.test")])
    await change(g, [HOST, applyPolicy(ROLES, [OWNER, wider]), "200"], [delegate, disable, EXCEEDS])
  await change(
    g,
    [HOST, applyPolicy(ROLES, [OWNER], "owner"), "200"],
    [delegate, disable, EXCEEDS],
    [delegate, applyPolicy(ROLES, [OWNER], "chat"), EXCEEDS],
    [HOST, applyPolicy(ROLES, [OWNER]), "200"],
    [delegate, disable, "200"]
  )
})

test("inviting back a removed person takes holding all they would get back", async () => {
  const g = await configured()
  const delegate = await g.key("access:manage", "access:read", "inference:chat")
  const again = invite("small@example.test", "chat")
  await change(g, [HOST, user("remove-user", "small@example.test"), "200"])
  for (const wider of [
    applyPolicy(ROLES, [OWNER, bindEmail("owner", "small@example.test")]),
    applyPolicy(ROLES, [OWNER, bindDomain("owner", "example.test")]),
    applyPolicy(ROLES, [OWNER], "owner")
  ])
    await change(g, [HOST, wider, "200"], [delegate, again, EXCEEDS])
  await change(g, [HOST, applyPolicy(ROLES, [OWNER]), "200"], [delegate, again, "201"])
})

test("replacing what everyone who signs in may do takes holding both the old and the new", async () => {
  const g = await newGateway()
  const delegate = await g.key("access:manage", "access:read", "inference:chat")
  const wider = await g.key("access:manage", "access:read", "inference:chat", "models:manage")
  const policy = applyPolicy([CHAT_ROLE, ADMIN_ROLE], [MINE])
  await change(
    g,
    [HOST, cloudflare("inference:chat", "models:manage"), "200"],
    [delegate, policy, EXCEEDS],
    [HOST, policy, "200"],
    [delegate, CLEAR, EXCEEDS],
    [delegate, cloudflare("inference:chat"), EXCEEDS],
    [wider, cloudflare("system:manage"), EXCEEDS],
    [wider, cloudflare("models:manage"), "200"]
  )
})

test("what counts is what the caller holds when the change is made", async () => {
  const g = await configured()
  const { id } = await g.apiKey(["access:manage", "access:read"])
  const stale = keyPrincipal(id, ...PERMISSIONS)
  await change(g, [stale, DISABLE, EXCEEDS])
  await Effect.runPromise(setAPIKeyScopes(g.store.sql, id, ["access:read"]))
  await change(g, [stale, DISABLE, "403 insufficient_permissions"])
  await Effect.runPromise(revokeAPIKey(g.store.sql, id))
  await change(g, [stale, DISABLE, "401 invalid_api_key"])
})

test("reading access is enough to test a policy, and for nothing that isn't clearly that", async () => {
  const g = await newGateway()
  const reader = await g.key("access:read")
  const testPolicy = { action: "test-policy", identity: { issuer: "https://id.example.com", subject: "someone" } }
  const refused = "403 insufficient_permissions"
  await change(
    g,
    [reader, testPolicy, "409 provider_not_configured"],
    [reader, DISABLE, refused],
    [reader, unregister("x"), refused],
    [reader, { action: "test-email-delivery", to: "someone@example.com" }, refused]
  )
  for (const body of [`{"action":"test-policy"`, `{"action":7}`, `[]`, `not json`, `{"action":"test-policy","x":`])
    expect([400, 403]).toContain((await ask(g, reader, "POST", ACCESS, body)).status)
})

const A = "https://a.example.test"
const B = "https://b.example.test"

test("an address is bound at one provider, named when there is more than one", async () => {
  const g = await newGateway()
  const roles = [CHAT_ROLE, ADMIN_ROLE]
  const me = bindEmail("admin", "me@example.test")
  const named = bindEmail("admin", "me@example.test", A)
  const none = "409 provider_not_configured"
  const atA = `"issuer":"${A}"`
  await change(
    g,
    [HOST, applyPolicy(roles, [me]), none],
    [HOST, applyPolicy(roles, [named]), none],
    [HOST, invite("x@example.test", "chat", A), none],
    [HOST, oidc("a", A), "200"],
    [HOST, applyPolicy(roles, [me, bindDomain("chat", "example.test")]), "200", atA],
    [HOST, invite("first@example.test", "chat"), "201", atA],
    [HOST, applyPolicy(roles, [me, bindEmail("chat", "y@example.test", B)]), "400 issuer_unknown"],
    [HOST, invite("x@example.test", "chat", B), "400 issuer_unknown"],
    [HOST, oidc("b", B), "200"],
    [
      HOST,
      applyPolicy(roles, [named, bindEmail("chat", "New@Example.TEST")]),
      "400 issuer_required",
      "A binding for new@example.test must name",
      A,
      B
    ],
    [HOST, invite("x@example.test", "chat"), "400 issuer_required", A, B],
    [HOST, invite("x@example.test", "chat", B), "201"],
    [
      HOST,
      applyPolicy(roles, [named, bindEmail("chat", "both@example.test", A), bindEmail("chat", "both@example.test", B)]),
      "200"
    ]
  )
  const signedInAtB = { ...person("browser:me", PERMISSIONS, "self@example.test") }
  const self = { ...signedInAtB, identity: { ...signedInAtB.identity!, issuer: B } }
  await change(
    g,
    [
      self,
      applyPolicy(roles, [named, bindEmail("admin", "self@example.test")]),
      "200",
      `"email":"self@example.test","issuer":"${B}"`
    ],
    [HOST, unregister("b"), "200"]
  )
  const { policy } = await access(g)
  expect(JSON.stringify(policy)).toContain(B)
  await change(g, [HOST, { action: "apply-policy", policy }, "200"])
})

describe("someone can always manage access", () => {
  test("sign-in changes", async () => {
    const g = await newGateway()
    const me = person("browser:me", PERMISSIONS, "me@example.test")
    const caller = { ...me, identity: { ...me.identity!, issuer: A } }
    const admins = [bindEmail("admin", "me@example.test", A), bindEmail("admin", "other@example.test", B)]
    const policy = (...bindings: Array<object>) => applyPolicy([CHAT_ROLE, ADMIN_ROLE], bindings)
    await change(
      g,
      [HOST, oidc("a", A), "200"],
      [HOST, oidc("b", B), "200"],
      [HOST, policy(...admins), "200"],
      [caller, unregister("a"), LOCKS_OUT, "your own access management"],
      [HOST, policy(admins[0]!), "200"],
      [HOST, unregister("a"), LOCKS_OUT],
      [HOST, oidc("a", "https://moved.example.test"), LOCKS_OUT],
      [HOST, cloudflare("inference:chat"), LOCKS_OUT],
      [HOST, DISABLE, LOCKS_OUT],
      [HOST, unregister("b"), "200"],
      [HOST, unregister("a"), LOCKS_OUT]
    )
    await g.apiKey(["access:manage"])
    await change(g, [HOST, oidc("b", B), "200"], [HOST, unregister("a"), "200"], [HOST, DISABLE, "200"])
  })

  test("changes to people and the policy", async () => {
    const g = await newGateway()
    const someone = (name: string) => {
      const p = person(`browser:${name}`, PERMISSIONS, `${name}@example.com`)
      return { ...p, identity: { ...p.identity!, issuer: "https://team.cloudflareaccess.com" } }
    }
    const owner = someone("owner")
    const admin = (name: string) => applyPolicy([CHAT_ROLE, ADMIN_ROLE], [bindEmail("admin", `${name}@example.com`)])
    const demoteOwner = user("replace-user-roles", "owner@example.com", ["chat"])
    await change(
      g,
      [HOST, cloudflare("inference:chat"), "200"],
      [HOST, admin("owner"), "200"],
      [HOST, invite("owner@example.com", "admin"), "201"],
      [HOST, invite("second@example.com", "chat"), "201"],
      [owner, user("disable-user", "Owner@Example.com"), LOCKS_OUT],
      [owner, user("remove-user", "owner@example.com"), LOCKS_OUT],
      [owner, admin("second"), "200"],
      [owner, demoteOwner, LOCKS_OUT],
      [someone("second"), demoteOwner, "200"],
      [owner, user("enable-user", "owner@example.com"), "200"],
      [HOST, user("disable-user", "second@example.com"), LOCKS_OUT],
      [HOST, user("remove-user", "second@example.com"), LOCKS_OUT],
      [HOST, applyPolicy([CHAT_ROLE], [], "chat"), "400 validation_failed", POLICY_LOCKOUT_MESSAGE],
      [HOST, CLEAR, "409 policy_conflict"],
      [HOST, user("remove-user", "owner@example.com"), "200"],
      [HOST, admin("third"), "200"],
      [HOST, user("remove-user", "second@example.com"), "200"],
      [HOST, CLEAR, LOCKS_OUT]
    )
  })
})

test("a policy whose addresses lost their providers says how many", async () => {
  const g = await configured()
  const unbound = async () => (await access(g)).unboundBindings
  expect(await unbound()).toBeUndefined()
  await Effect.runPromise(g.store.sql.unsafe(`DELETE FROM binding_issuers`))
  expect(await unbound()).toBe(1)
  await Effect.runPromise(disableAccess(g.root.dir))
  expect(await unbound()).toBeUndefined()
})

test("email delivery that is missing or unreadable is said as such", async () => {
  const g = await configured()
  const registration = { kind: "magic-link", id: "email", name: "Email" }
  const needEmail = [
    { action: "upsert-magic-link", registration, origin: "https://lb.example.test", permissions: ["inference:chat"] },
    { ...invite("friend@example.test", "chat"), sendEmail: true },
    { action: "test-email-delivery", to: "friend@example.test" }
  ]
  for (const body of needEmail) await change(g, [HOST, body, "409 email_delivery_not_configured"])
  fs.writeFileSync(join(g.root.dir, "email-delivery.json"), "{", { mode: 0o600 })
  const how = "Invalid email-delivery.json. Configure email delivery again with the LocalBase CLI."
  for (const body of needEmail) await change(g, [HOST, body, "409 email_delivery_unreadable", how])
  await change(g, [HOST, emailDelivery(), "200", `"authentication":"none"`])
})

test("shapes the API refuses", async () => {
  const g = await newGateway()
  const identity = { issuer: "https://x.test", subject: "s" }
  const empty = { roles: [], bindings: [], defaultRole: null }
  const sound = cloudflare()
  for (const body of [
    { ...DISABLE, x: 1 },
    { ...DISABLE, Action: "disable" },
    unregister(""),
    { action: "remove-registration", registrationId: null },
    { action: "test-email-delivery", to: "not an address" },
    user("invite-user", "x@example.test", []),
    user("replace-user-roles", "x@example.test"),
    JSON.stringify({ action: "apply-policy", policy: empty }),
    { action: "apply-policy", expectedPolicyRevision: "abc", policy: empty },
    JSON.stringify(CLEAR),
    { action: "test-policy", identity: { ...identity, subject: "" } },
    { action: "test-policy", identity: { ...identity, extra: 1 } },
    { ...sound, origin: sound.origin + "/" },
    { ...sound, permissions: undefined },
    { ...oidc("a", A), registration: { ...oidc("a", A).registration, kind: "magic-link" } },
    { ...emailDelivery(), config: { ...emailDelivery().config, extra: 1 } },
    { action: "nope" }
  ])
    await change(g, [HOST, body, "400 validation_failed"])
  const got = await ask(g, HOST, "GET", ACCESS)
  expect([outcome(got), got.json]).toEqual([
    "200",
    { config: null, emailDelivery: null, policy: null, policyRevision: null, roles: [], users: [] }
  ])
})
