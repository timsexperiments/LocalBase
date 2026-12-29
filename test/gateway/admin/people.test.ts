// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Removing someone ends what they had, inviting their address again starts over, and their API keys are named. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { PERMISSIONS } from "../../../src/auth/auth.ts"
import { saveAccess } from "../../../src/auth/access.ts"
import { createSession } from "../../../src/auth/users.ts"
import { SESSION_COOKIE } from "../../../src/auth/browser.ts"
import {
  directAccess,
  type Gateway,
  newGateway,
  person,
  PROVIDER,
  raw,
  SIGN_IN_HOST,
  SIGN_IN_ORIGIN,
  uiHeaders
} from "../gatewaytest.ts"
import {
  ACCESS,
  applyPolicy,
  ask,
  bindEmail,
  createKey,
  HOST,
  keyPrincipal,
  KEYS,
  post,
  revokeKey,
  role,
  rotateKey
} from "./admin.ts"

const EMAIL_LINK = SIGN_IN_ORIGIN + "/magic-link"
const SAM = "sam@example.com"
const act = (action: string, email = SAM) => ({ action, email })
const invite = (roles: ReadonlyArray<string>, issuer: string, email = SAM) => ({
  action: "invite-user",
  email,
  roles,
  issuer
})
const POLICY = applyPolicy(
  [role("chat", "inference:chat"), role("admin", ...PERMISSIONS)],
  [bindEmail("admin", "boss@example.com", PROVIDER)]
)

const signingIn = async (whole = true) => {
  const access = directAccess()
  const g = await newGateway(whole ? { whole, access } : {})
  await Effect.runPromise(saveAccess(g.root.dir, access))
  return g
}

/** A session of an account, and what the key list answers it, over HTTP as a browser asks. */
const signIn = async (g: Gateway, issuer: string, subject: string, verifiedEmail = SAM) => {
  const token = await Effect.runPromise(createSession(g.store, "r", { issuer, subject, verifiedEmail }))
  const headers = uiHeaders(`${SESSION_COOKIE}=${token}`, SIGN_IN_ORIGIN)
  return async () => (await raw(g.listening.port, "GET", "/app/api" + KEYS, headers, "", SIGN_IN_HOST)).status
}

describe("a removed person whose address is invited again", () => {
  test("gets nothing back through an old session or account, only through the new invitation", async () => {
    const g = await signingIn()
    await post(g, ACCESS, [HOST, POLICY, "200"], [HOST, invite(["chat"], PROVIDER), "201"])
    const old = await signIn(g, PROVIDER, "old-sam")
    expect(await old()).toBe(403)
    await post(g, ACCESS, [HOST, act("remove-user"), "200"])
    expect(await old()).toBe(401)
    await post(g, ACCESS, [HOST, invite(["admin"], EMAIL_LINK), "201"])
    expect(await old()).toBe(401)
    // The same account signing in again isn't what this invitation was for.
    const again = await signIn(g, PROVIDER, "old-sam")
    expect(await again()).toBe(403)
    const user = (await g.as(HOST, "GET", ACCESS)).json.users[0]
    expect(user).toMatchObject({ email: SAM, status: "pending" })
    expect(await (await signIn(g, EMAIL_LINK, user.id))()).toBe(200)
    expect(await again()).toBe(403)
  }, 60_000)

  test("can use the same account, once the invitation is for that provider", async () => {
    const g = await signingIn()
    await post(g, ACCESS, [HOST, POLICY, "200"], [HOST, invite(["chat"], PROVIDER), "201"])
    await signIn(g, PROVIDER, "sam")
    await post(g, ACCESS, [HOST, act("remove-user"), "200"], [HOST, invite(["admin"], PROVIDER), "201"])
    expect(await (await signIn(g, PROVIDER, "sam"))()).toBe(200)
  }, 60_000)
})

test("disabling, enabling and signing out end someone's sessions, and nobody else's", async () => {
  const g = await signingIn()
  await post(g, ACCESS, [HOST, POLICY, "200"], [HOST, invite(["admin"], PROVIDER), "201"])
  const boss = await signIn(g, PROVIDER, "boss", "boss@example.com")
  const sam = await signIn(g, PROVIDER, "sam")
  expect([await boss(), await sam()]).toEqual([200, 200])
  await post(g, ACCESS, [HOST, act("disable-user"), "200"], [HOST, act("enable-user"), "200"])
  expect([await boss(), await sam()]).toEqual([200, 401])
  // An address the provider has changed since is still the account linked to them.
  const renamed = await signIn(g, PROVIDER, "sam", "samuel@example.com")
  expect(await renamed()).toBe(200)
  const small = keyPrincipal((await g.apiKey(["access:manage"])).id, "access:manage")
  await post(
    g,
    ACCESS,
    [small, act("sign-out-user"), "403 exceeds_caller_permissions"],
    [small, act("sign-out-user", "boss@example.com"), "403 exceeds_caller_permissions"],
    [HOST, act("sign-out-user"), "200", `"sessionsEnded":1`]
  )
  expect([await boss(), await renamed()]).toEqual([200, 401])
  // The boss has no record, only a binding.
  await post(g, ACCESS, [HOST, act("sign-out-user", "BOSS@example.com"), "200", `"sessionsEnded":1`])
  expect(await boss()).toBe(401)
}, 60_000)

test("signing someone out takes holding what the accounts it signs out can do", async () => {
  const g = await signingIn()
  const boss = { kind: "subject", role: "admin", issuer: PROVIDER, subject: "strong" }
  await post(g, ACCESS, [HOST, applyPolicy([role("admin", ...PERMISSIONS)], [boss]), "200"])
  const strong = await signIn(g, PROVIDER, "strong", "strong@example.com")
  const small = keyPrincipal((await g.apiKey(["access:manage"])).id, "access:manage")
  const strongs = act("sign-out-user", "strong@example.com")
  await post(g, ACCESS, [small, strongs, "403 exceeds_caller_permissions"])
  expect(await strong()).toBe(200)
  await post(g, ACCESS, [HOST, strongs, "200", `"sessionsEnded":1`])
  expect(await strong()).toBe(401)
}, 60_000)

test("who made a key is kept, and shown with an address only to someone who may see people", async () => {
  const g = await newGateway()
  const made = await post(g, KEYS, [person("sam", PERMISSIONS, SAM), createKey(["keys:manage", "keys:read"]), "201"])
  expect(made.json.key.createdBy).toEqual({ kind: "person", email: SAM, issuer: PROVIDER, subject: "sam" })
  const { id } = made.json.key
  const child = (await post(g, KEYS, [made.json.secret, createKey([]), "201"])).json.key
  expect(child.createdBy).toEqual({ kind: "api-key", keyId: id })
  await post(g, KEYS, [HOST, rotateKey(child.id), "200"])
  const keysOnly = keyPrincipal((await g.apiKey(["keys:read", "keys:manage"])).id, "keys:read", "keys:manage")
  const shown = await ask(g, keysOnly, "GET", KEYS)
  expect(shown.json.keys.map((k: any) => [k.createdBy, k.rotatedBy])).toEqual([
    [{ kind: "person" }, undefined],
    [{ kind: "api-key", keyId: id }, { kind: "environment" }],
    [{ kind: "computer" }, undefined]
  ])
  const changed = await post(g, KEYS, [keysOnly, revokeKey(id), "200"])
  for (const answer of [shown, changed]) expect(answer.body).not.toContain(SAM)
})

test("removing someone names the keys they leave, to those who may see keys", async () => {
  const g = await signingIn(false)
  await post(g, ACCESS, [HOST, POLICY, "200"])
  const sam = person("sam", PERMISSIONS, SAM)
  const mine = (await post(g, KEYS, [sam, createKey(["keys:manage"]), "201"])).json
  const child = (await post(g, KEYS, [mine.secret, createKey([]), "201"])).json.key.id
  const ended = (await post(g, KEYS, [sam, createKey([]), "201"])).json.key.id
  const rotated = (await g.apiKey([])).id
  await post(g, KEYS, [sam, revokeKey(ended), "200"], [sam, rotateKey(rotated), "200"])
  const old = (await g.apiKey([])).id
  await Effect.runPromise(g.store.sql`DELETE FROM api_key_makers WHERE key_id = ${old}`)
  await post(g, ACCESS, [HOST, invite(["chat"], PROVIDER), "201"])
  const left = (await post(g, ACCESS, [HOST, act("remove-user"), "200"])).json.keysLeft
  expect({ ...left, keys: left.keys.map((k: any) => k.id).sort() }).toEqual({
    count: 3,
    keys: [mine.key.id, child, rotated].sort(),
    unknownMaker: 1
  })
  // They still work.
  await post(g, KEYS, [mine.secret, createKey([]), "201"])
  await post(g, ACCESS, [HOST, invite(["chat"], PROVIDER), "201"])
  const people = ["access:manage", "inference:chat"]
  const small = keyPrincipal((await g.apiKey(people)).id, ...people)
  expect((await post(g, ACCESS, [small, act("remove-user"), "200"])).json.keysLeft).toEqual({
    count: 4,
    unknownMaker: 1
  })
})
