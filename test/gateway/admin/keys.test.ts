// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** API keys: nobody grants, takes or outlives more than they hold, and somebody can always manage access. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { DEFAULT_KEY_SCOPES, PERMISSIONS } from "../../../src/auth/auth.ts"
import {
  apiKeyById,
  createAPIKey,
  hashKey,
  listAPIKeys,
  revokeAPIKey,
  setAPIKeyScopes
} from "../../../src/store/keys.ts"
import { type Gateway, newGateway, person, PROVIDER } from "../gatewaytest.ts"
import {
  ACCESS,
  applyPolicy,
  ask,
  bindEmail,
  createKey,
  HOST,
  keyPrincipal,
  KEYS,
  oidc,
  outcome,
  post,
  revokeKey,
  role,
  rotateKey,
  setScopes
} from "./admin.ts"

const EXCEEDS = "403 exceeds_caller_permissions"
const TOO_LONG = "403 exceeds_caller_expiry"
const LOCKS_OUT = "409 would_lock_out_admins"
const NOT_A_KEY = "401 invalid_api_key"

const stored = (g: Gateway, id: string) => Effect.runPromise(apiKeyById(g.store.sql, id))
const count = async (g: Gateway) => (await Effect.runPromise(listAPIKeys(g.store.sql))).length
const keyFor = async (g: Gateway, days: number, ...scopes: ReadonlyArray<string>) => {
  const { key, raw } = await Effect.runPromise(createAPIKey(g.store.sql, "timed", [...scopes], days))
  return { id: key.id, raw, expiresAt: key.expiresAt ?? "never" }
}
/** Any request a manager of keys may make: whether the key still works. */
const PROBE = createKey([])

test.each(["a key", "a session"])("%s grants and takes only what it holds", async (as) => {
  const g = await newGateway()
  const held = ["keys:manage", "keys:read", "models:read"]
  const me = await g.apiKey(held)
  const caller = as === "a key" ? me.raw : person("browser:x", held)
  const wide = await g.apiKey(["keys:manage", "models:read", "access:manage"])
  const small = await g.apiKey(["models:read"])
  const other = await g.apiKey(["keys:read"])
  const before = await count(g)
  const refusal = await post(g, KEYS, [caller, createKey(["models:read", "access:manage", "models:manage"]), EXCEEDS])
  expect(refusal.error.message).toContain("access:manage")
  expect(refusal.error.message).toContain("models:manage")
  expect(refusal.error.message).not.toContain("models:read")
  await post(
    g,
    KEYS,
    [caller, setScopes(small.id, "models:read", "access:read"), EXCEEDS],
    [caller, setScopes(wide.id, "models:read"), EXCEEDS],
    [caller, revokeKey(wide.id), EXCEEDS]
  )
  const taken = await post(g, KEYS, [caller, rotateKey(wide.id), EXCEEDS])
  expect(taken.body).not.toMatch(/access:manage|"secret"/)
  expect(await count(g)).toBe(before)
  expect((await stored(g, small.id)).scopes).toEqual(["models:read"])
  await post(g, KEYS, [wide.raw, PROBE, "201"])
  await post(
    g,
    KEYS,
    [caller, createKey(held), "201"],
    [caller, createKey([]), "201"],
    [caller, setScopes(small.id, "models:read", "keys:read"), "200"],
    [caller, revokeKey(small.id), "200"],
    [small.raw, PROBE, NOT_A_KEY]
  )
  const { secret } = (await post(g, KEYS, [caller, rotateKey(other.id), "200"])).json
  await post(g, KEYS, [other.raw, PROBE, NOT_A_KEY], [secret, PROBE, "403 insufficient_permissions"])
})

test("a key can't make or change one that outlasts it", async () => {
  const g = await newGateway()
  const held = ["keys:manage", "keys:read", "models:read"]
  const short = await keyFor(g, 10, ...held)
  const forever = await g.apiKey(held)
  const longer = await keyFor(g, 30, "models:read")
  const sooner = await keyFor(g, 5, "models:read")
  await post(
    g,
    KEYS,
    [short.raw, createKey(["models:read"]), TOO_LONG, short.expiresAt, "can't outlast it"],
    [short.raw, createKey(["models:read"], 11), TOO_LONG],
    [short.raw, createKey(["models:read"], 9), "201"],
    [short.raw, rotateKey(longer.id), TOO_LONG],
    [short.raw, rotateKey(sooner.id), "200"],
    [short.raw, setScopes(longer.id, "models:read", "keys:read"), TOO_LONG],
    [short.raw, setScopes(longer.id), "200"],
    [short.raw, setScopes(sooner.id, "models:read", "keys:read"), "200"],
    [short.raw, revokeKey(longer.id), "200"],
    [short.raw, rotateKey(short.id), "200"],
    [forever.raw, createKey(["models:read"]), "201"],
    [person("browser:x", held), createKey(["models:read"]), "201"]
  )
  expect((await stored(g, short.id)).expiresAt).toBe(short.expiresAt)
})

describe("what counts is what the caller holds when the change is made", () => {
  test("a key's scopes", async () => {
    const g = await newGateway()
    const { id } = await g.apiKey(["keys:manage", "access:manage"])
    const other = await g.apiKey(["keys:read"])
    const stale = keyPrincipal(id, "keys:manage", "access:manage", "models:manage")
    await post(g, KEYS, [stale, createKey(["models:manage"]), EXCEEDS])
    await Effect.runPromise(setAPIKeyScopes(g.store.sql, id, ["access:manage"]))
    await post(g, KEYS, [stale, rotateKey(other.id), "403 insufficient_permissions"])
    await Effect.runPromise(revokeAPIKey(g.store.sql, id))
    await post(g, KEYS, [stale, PROBE, NOT_A_KEY])
  })

  test("a person's role", async () => {
    const g = await newGateway({ signIn: [] })
    const who = (name: string, ...permissions: Array<string>) =>
      person(`browser:${name}`, permissions, `${name}@example.com`)
    const roles = [role("boss", "access:manage", "keys:manage"), role("small", "keys:read")]
    const bindings = [bindEmail("boss", "boss@example.com"), bindEmail("small", "small@example.com")]
    await post(g, ACCESS, [HOST, oidc("idp", PROVIDER), "200"])
    await post(g, ACCESS, [HOST, applyPolicy(roles, bindings), "200"])
    await post(
      g,
      KEYS,
      [who("small", "keys:manage", "keys:read"), createKey(["keys:read"]), "403 insufficient_permissions"],
      [who("boss", "keys:manage"), createKey(["keys:manage"]), "201"]
    )
  })
})

describe("the last key that can manage access", () => {
  test("can't be taken away by anyone, itself included", async () => {
    const g = await newGateway()
    const last = await g.apiKey(["keys:manage", "access:manage"])
    const plain = await g.apiKey(["keys:manage"])
    await post(
      g,
      KEYS,
      [HOST, rotateKey(last.id), LOCKS_OUT],
      [HOST, revokeKey(last.id), LOCKS_OUT],
      [HOST, setScopes(last.id, "keys:manage"), LOCKS_OUT],
      [last.raw, revokeKey(last.id), LOCKS_OUT],
      [last.raw, setScopes(last.id, "keys:manage"), LOCKS_OUT, "remove access:manage from the API key you are using"],
      [HOST, setScopes(last.id, "keys:manage", "access:manage", "models:read"), "200"],
      [last.raw, revokeKey(plain.id), "200"]
    )
    expect((await stored(g, last.id)).keyHash).toBe(hashKey(last.raw))
    const { secret } = (await post(g, KEYS, [last.raw, rotateKey(last.id), "200"])).json
    await post(g, KEYS, [last.raw, PROBE, NOT_A_KEY], [secret, PROBE, "201"])
    await g.apiKey(["access:manage"])
    await post(g, KEYS, [HOST, rotateKey(last.id), "200"])
  })

  test("any other may revoke or narrow itself", async () => {
    const g = await newGateway()
    await g.apiKey(["access:manage"])
    const me = await g.apiKey(["keys:manage", "access:manage", "models:read"])
    await post(
      g,
      KEYS,
      [me.raw, setScopes(me.id, "keys:manage", "models:read"), LOCKS_OUT],
      [me.raw, setScopes(me.id, "keys:manage", "access:manage"), "200"],
      [me.raw, revokeKey(me.id), "200", `"revokedAt"`],
      [me.raw, PROBE, NOT_A_KEY]
    )
  })
})

test.each([
  ["the environment's key", HOST],
  ["a local session", person("local")],
  ["the page of a gateway without authentication", person("no-auth")]
])("%s may grant everything", async (_, who) => {
  const g = await newGateway()
  for (const scopes of [["inference:chat", "models:read"], DEFAULT_KEY_SCOPES, PERMISSIONS])
    await post(g, KEYS, [who, createKey(scopes), "201"])
})

test("a key's secret is shown once, and the list has no hash", async () => {
  const g = await newGateway()
  const reader = await g.key("keys:read")
  const made = await post(g, KEYS, [HOST, createKey(["models:read"], 3650), "201"])
  expect(made.headers.get("cache-control")).toBe("no-store")
  expect(Object.keys(made.json)).toEqual(["key", "secret"])
  expect(made.json.key.expiresAt).toBeString()
  const list = await ask(g, reader, "GET", KEYS)
  expect(
    list.json.keys.map((k: object) => Object.keys(k)).sort((a: object[], b: object[]) => a.length - b.length)
  ).toEqual([
    ["createdAt", "createdBy", "id", "lastRotatedAt", "name", "prefix", "scopes"],
    ["createdAt", "createdBy", "expiresAt", "id", "lastRotatedAt", "name", "prefix", "scopes"]
  ])
  expect(list.body).not.toContain(made.json.secret)
  expect(list.body).not.toContain(hashKey(made.json.secret))
})

test("who and what the route refuses", async () => {
  const g = await newGateway()
  const create = { action: "create", name: "x", scopes: [] }
  await post(
    g,
    KEYS,
    [await g.key("keys:read"), create, "403 insufficient_permissions"],
    ["lb_nope", create, NOT_A_KEY],
    [HOST, rotateKey("key_missing"), "404 key_not_found"],
    [HOST, `{${" ".repeat(64 * 1024)}}`, "413 payload_too_large"]
  )
  const put = await ask(g, HOST, "PUT", KEYS, "{}")
  expect([outcome(put), put.headers.get("allow")]).toEqual(["405", "GET, POST"])
  for (const body of [
    { ...create, name: " " },
    { ...create, name: "x".repeat(129) },
    { ...create, scopes: undefined },
    { ...create, scopes: ["nope"] },
    { ...create, keyId: "k" },
    { ...create, extra: 1 },
    { ...create, Name: "y" },
    ...[1.5, 0, 3651, "5"].map((expiresDays) => ({ ...create, expiresDays })),
    { action: "rotate", keyId: "" },
    { action: "rotate", keyId: "k", name: "x" },
    { action: "revoke", keyId: "k", scopes: [] },
    { action: "nope" },
    [],
    `"create"`
  ])
    await post(g, KEYS, [HOST, body, "400 validation_failed"])
})
