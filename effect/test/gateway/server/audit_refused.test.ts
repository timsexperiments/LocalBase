// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * audit_refused_test.go: every grant, rotation and revocation names who did it, and a refused one is
 * recorded too. Nothing a caller sends reaches the log unchecked, and no secret reaches it at all.
 */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import type { Principal } from "../../../src/auth/auth.ts"
import { createAPIKey } from "../../../src/store/keys.ts"
import { keyAction } from "../admin/keys/harness.ts"
import { type Gateway, newGateway } from "../gatewaytest.ts"

const EXCEEDS = "exceeds_caller_permissions"
const KEYS = "/_localbase/api-keys"

interface Entry {
  readonly msg: string
  readonly event: string
  readonly action: string
  readonly actor_kind: string
  readonly actor_id: string
  readonly target_kind: string
  readonly target_id: string
  readonly reason: string
  readonly scopes: string
  readonly status: number
}

const str = (v: unknown) => (typeof v === "string" ? v : "")

const entries = (g: Gateway): Array<Entry> =>
  g.logs.records.map((r) => {
    const a = { ...r.ann, ...r.attrs }
    return {
      msg: r.message,
      event: str(a["event"]),
      action: str(a["action"]),
      actor_kind: str(a["actor_kind"]),
      actor_id: str(a["actor_id"]),
      target_kind: str(a["target_kind"]),
      target_id: str(a["target_id"]),
      reason: str(a["reason"]),
      scopes: str(a["scopes"]),
      status: typeof a["status"] === "number" ? a["status"] : 0
    }
  })

const fixture = async () => {
  const g = await newGateway()
  const key = async (name: string, ...scopes: Array<string>) => {
    const k = await Effect.runPromise(createAPIKey(g.store.sql, name, scopes))
    return { id: k.key.id, raw: k.raw }
  }
  const post = async (token: string, body: string) => {
    const res = await g.fetch(KEYS, {
      method: "POST",
      token,
      headers: { "Content-Type": "application/json" },
      body
    })
    return { status: res.status, body: await res.text() }
  }
  const expectAnswer = async (token: string, body: string, status: number, code: string) => {
    const r = await post(token, body)
    expect([body, r.status]).toEqual([body, status])
    if (code !== "") expect(r.body).toContain(`"code":"${code}"`)
    return r.body
  }
  return { g, key, post, expectAnswer }
}

const secretOf = (body: string): string => {
  const s = (JSON.parse(body) as { secret?: string }).secret ?? ""
  expect(s).not.toBe("")
  return s
}

test("key changes and refusals are audited", async () => {
  const f = await fixture()
  const narrow = await f.key("narrow", "keys:manage", "keys:read")
  const wide = await f.key("wide", "keys:manage", "access:manage")
  const small = await f.key("small", "keys:read")
  const nothing = await f.key("nothing", "models:read")

  const created = await f.expectAnswer(narrow.raw, `{"action":"create","name":"made","scopes":["keys:read"]}`, 201, "")
  const rotated = await f.expectAnswer(narrow.raw, keyAction("rotate", small.id), 200, "")
  await f.expectAnswer(narrow.raw, keyAction("set-scopes", small.id, "keys:read", "keys:manage"), 200, "")
  await f.expectAnswer(narrow.raw, keyAction("revoke", small.id), 200, "")
  await f.expectAnswer(narrow.raw, keyAction("rotate", wide.id), 403, EXCEEDS)
  await f.expectAnswer(narrow.raw, `{"action":"create","name":"more","scopes":["access:manage"]}`, 403, EXCEEDS)
  await f.post(nothing.raw, `{"action":"create","name":"x","scopes":[]}`)
  await f.post("lb_notarealkeyatall", `{"action":"create","name":"x","scopes":[]}`)
  // What a refused caller sends stays out of the log, whatever it is.
  const planted = "lb_plantedSecretValueQ7"
  await f.expectAnswer(narrow.raw, `{"action":"${planted}"}`, 400, "validation_failed")
  await f.expectAnswer(narrow.raw, `{"action":"rotate","keyId":"${planted}"}`, 404, "key_not_found")

  const all = entries(f.g)
  const find = (event: string, action: string, target: string): Entry => {
    const e = all.find((x) => x.event === event && x.action === action && (target === "" || x.target_id === target))
    expect(e === undefined ? `no ${event} ${action} ${target}` : "").toBe("")
    return e!
  }
  const changed = "audit.api-key-changed"
  const refused = "audit.api-key-refused"
  const madeId = (JSON.parse(created) as { key: { id: string } }).key.id
  let e = find(changed, "create", madeId)
  expect([e.actor_kind, e.actor_id, e.target_kind, e.scopes]).toEqual(["api-key", narrow.id, "api-key", "keys:read"])
  expect(find(changed, "rotate", small.id).actor_id).toBe(narrow.id)
  e = find(changed, "set-scopes", small.id)
  expect(e.actor_id).toBe(narrow.id)
  expect(["keys:read,keys:manage", "keys:manage,keys:read"]).toContain(e.scopes)
  expect(find(changed, "revoke", small.id).actor_id).toBe(narrow.id)
  e = find(refused, "rotate", wide.id)
  expect([e.actor_id, e.status, e.reason, e.target_kind]).toEqual([narrow.id, 403, EXCEEDS, "api-key"])
  e = find(refused, "create", "")
  expect([e.actor_id, e.reason]).toEqual([narrow.id, EXCEEDS])
  // A caller with no standing is recorded without its request being read.
  expect(
    all.some(
      (x) =>
        x.event === refused &&
        x.status === 403 &&
        x.reason === "insufficient_permissions" &&
        x.actor_kind === "api-key" &&
        x.action === ""
    )
  ).toBe(true)
  expect(all.filter((x) => x.event === refused && x.status === 401)).toEqual([])
  const log = JSON.stringify(f.g.logs.records)
  for (const [name, secret] of [
    ["created", secretOf(created)],
    ["rotated", secretOf(rotated)],
    ["narrow", narrow.raw],
    ["planted", planted],
    ["unknown", "lb_notarealkeyatall"]
  ] as const) {
    expect([name, log.includes(secret)]).toEqual([name, false])
  }
  expect(all.length).toBeGreaterThanOrEqual(10)
})

// The same as a session: the audit names the session's id, never its email.
test("session key changes are audited", async () => {
  const f = await fixture()
  const owner = "browser:person-hash"
  const person: Principal = {
    kind: "browser-session",
    id: owner,
    name: "person@example.com",
    permissions: ["keys:manage", "keys:read", "models:read"],
    identity: { issuer: "https://idp.invalid", subject: "p", verifiedEmail: "person@example.com" }
  }
  const post = (body: string) =>
    Effect.runPromise(
      f.g.server
        .call(person, "POST", KEYS, "application/json", new TextEncoder().encode(body))
        .pipe(Effect.provide(f.g.logs.layer))
    )
  const wide = await f.key("wide", "keys:manage", "access:manage")
  expect((await post(keyAction("rotate", wide.id))).status).toBe(403)
  expect((await post(`{"action":"create","name":"mine","scopes":["keys:read"]}`)).status).toBe(201)
  const all = entries(f.g)
  expect(
    all.some(
      (e) =>
        e.event === "audit.api-key-refused" &&
        e.action === "rotate" &&
        e.actor_kind === "browser-session" &&
        e.actor_id === owner
    )
  ).toBe(true)
  expect(
    all.some(
      (e) =>
        e.event === "audit.api-key-changed" &&
        e.action === "create" &&
        e.actor_kind === "browser-session" &&
        e.actor_id === owner
    )
  ).toBe(true)
  expect(JSON.stringify(f.g.logs.records)).not.toContain("person@example.com")
})
