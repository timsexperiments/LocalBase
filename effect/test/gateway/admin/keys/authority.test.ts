// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The key and access rules over the keys Handler alone: internal/gateway/key_authority_test.go,
 * access_authority_test.go, lockout_test.go, policy_lockout_test.go and email_unreadable_test.go,
 * without the gateway around the handler (the audit lines and the /app/api forward are the gateway's).
 */
import { afterAll, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { type BrowserAccess, disableAccess, loadAccess } from "../../../../src/auth/access.ts"
import { DEFAULT_KEY_SCOPES, PERMISSIONS, type Principal } from "../../../../src/auth/auth.ts"
import { Browser } from "../../../../src/auth/browser.ts"
import { issuersOf } from "../../../../src/auth/issuers.ts"
import { binding, POLICY_LOCKOUT_MESSAGE } from "../../../../src/auth/policy.ts"
import { applyPolicy } from "../../../../src/auth/policyStore.ts"
import { apiKeyById, hashKey, listAPIKeys, revokeAPIKey, setAPIKeyScopes } from "../../../../src/store/keys.ts"
import { cleanUpAfterAll, run } from "../../../store/helpers.ts"
import {
  ACCESS_ROUTE,
  ADMIN_ROLE,
  CHAT_ROLE,
  CONFIGURE_CLOUDFLARE,
  type Harness,
  type HarnessOptions,
  HOST,
  keyAction,
  KEYS_ROUTE,
  newHarness,
  policyRequest
} from "./harness.ts"

cleanUpAfterAll()
const harnesses: Array<Harness> = []
afterAll(async () => {
  for (const h of harnesses.splice(0)) await h.close()
})

const EXCEEDS = "exceeds_caller_permissions"

const person = (id: string, permissions: ReadonlyArray<string>, identity?: Principal["identity"]): Principal => ({
  kind: "browser-session",
  id,
  name: "",
  permissions,
  identity
})

/** keyFixture */
const keyFixture = async (o: HarnessOptions = {}) => {
  const k = await newHarness(o)
  harnesses.push(k)
  const expectKey = async (secret: string, body: string, status: number, code: string) => {
    const a = await k.post(secret, KEYS_ROUTE, body)
    if (a.status !== status || a.code !== code)
      throw new Error(`${body}: ${a.status} ${a.body}, want ${status} ${code}`)
    return a.body
  }
  const access = async (secret: string, body: string, status: number, code: string) => {
    const a = await k.post(secret, ACCESS_ROUTE, body)
    if (a.status !== status || a.code !== code)
      throw new Error(`${body}: ${a.status} ${a.body}, want ${status} ${code}`)
    return a.body
  }
  const stored = (id: string) => run(apiKeyById(k.st.sql, id))
  const asCaller = (p: Principal, body: string, path = KEYS_ROUTE) => k.call(p, "POST", path, body)
  return { ...k, expectKey, access, stored, asCaller }
}

const secretOf = (body: string): string => {
  const v = JSON.parse(body) as { secret?: string }
  if (v.secret === undefined || v.secret === "") throw new Error("no secret in the response")
  return v.secret
}

describe("key authority", () => {
  test("a create grants only what the caller holds", async () => {
    const f = await keyFixture()
    const { secret: narrow } = await f.key("narrow", 0, "keys:manage", "keys:read", "models:read")
    const before = (await run(listAPIKeys(f.st.sql))).length
    const out = await f.expectKey(
      narrow,
      `{"action":"create","name":"more","scopes":["models:read","access:manage","models:manage"]}`,
      403,
      EXCEEDS
    )
    // It names what is missing in the caller's terms, and only that.
    expect(out).toContain("access:manage")
    expect(out).toContain("models:manage")
    expect(out).not.toContain("models:read")
    expect((await run(listAPIKeys(f.st.sql))).length).toBe(before)
    await f.expectKey(narrow, `{"action":"create","name":"one","scopes":["inference:chat"]}`, 403, EXCEEDS)
    await f.expectKey(
      narrow,
      `{"action":"create","name":"same","scopes":["keys:manage","keys:read","models:read"]}`,
      201,
      ""
    )
    await f.expectKey(narrow, `{"action":"create","name":"part","scopes":["models:read"]}`, 201, "")
    await f.expectKey(narrow, `{"action":"create","name":"nothing","scopes":[]}`, 201, "")
  })

  test("set-scopes stays within the caller", async () => {
    const f = await keyFixture()
    const { key: me, secret: narrow } = await f.key("narrow", 0, "keys:manage", "keys:read", "models:read")
    const { key: small, secret: smallSecret } = await f.key("small", 0, "models:read")
    const { key: wide } = await f.key("wide", 0, "keys:manage", "keys:read", "models:read", "models:manage")
    await f.expectKey(
      narrow,
      keyAction("set-scopes", me.id, "keys:manage", "keys:read", "models:read", "access:read"),
      403,
      EXCEEDS
    )
    expect((await f.stored(me.id)).scopes).not.toContain("access:read")
    await f.expectKey(narrow, keyAction("set-scopes", small.id, "models:read", "access:read"), 403, EXCEEDS)
    expect((await f.post(smallSecret, ACCESS_ROUTE, `{"action":"test-policy"}`)).status).toBe(403)
    await f.expectKey(narrow, keyAction("set-scopes", wide.id, "models:read"), 403, EXCEEDS)
    expect((await f.stored(wide.id)).scopes).toContain("models:manage")
    await f.expectKey(narrow, keyAction("set-scopes", small.id, "models:read", "keys:read"), 200, "")
    await f.expectKey(narrow, keyAction("set-scopes", small.id), 400, "validation_failed")
  })

  test("rotate and revoke stay within the caller", async () => {
    const f = await keyFixture()
    const { secret: narrow } = await f.key("narrow", 0, "keys:manage", "keys:read")
    const { key: owner, secret: ownerSecret } = await f.key("owner", 0, "keys:manage", "keys:read", "access:manage")
    const { key: peer, secret: peerSecret } = await f.key("peer", 0, "keys:read")
    const { key: second, secret: secondSecret } = await f.key("second", 0, "keys:read")
    const out = await f.expectKey(narrow, keyAction("rotate", owner.id), 403, EXCEEDS)
    expect(out).not.toContain("access:manage")
    expect(out).not.toContain(`"secret"`)
    await f.expectKey(narrow, keyAction("revoke", owner.id), 403, EXCEEDS)
    await f.expectKey(ownerSecret, `{"action":"create","name":"proof","scopes":[]}`, 201, "")
    const fresh = secretOf(await f.expectKey(narrow, keyAction("rotate", peer.id), 200, ""))
    expect((await f.post(peerSecret, KEYS_ROUTE, `{"action":"create","name":"x","scopes":[]}`)).status).toBe(401)
    expect(fresh).not.toBe(peerSecret)
    await f.expectKey(narrow, keyAction("revoke", second.id), 200, "")
    expect((await f.post(secondSecret, KEYS_ROUTE, `{"action":"create","name":"x","scopes":[]}`)).status).toBe(401)
  })

  test("a key's life is limited by the calling key", async () => {
    const f = await keyFixture()
    const { key: short, secret: shortSecret } = await f.key("short", 10, "keys:manage", "keys:read", "models:read")
    const { key: forever, secret: foreverSecret } = await f.key(
      "forever",
      0,
      "keys:manage",
      "keys:read",
      "models:read",
      "access:read"
    )
    const { key: longer } = await f.key("longer", 30, "models:read")
    const { key: sooner } = await f.key("sooner", 5, "models:read")
    const life = "exceeds_caller_expiry"
    const out = await f.expectKey(shortSecret, `{"action":"create","name":"never","scopes":["models:read"]}`, 403, life)
    expect(out).toContain(short.expiresAt ?? "?")
    expect(out).toContain("can't outlast it")
    await f.expectKey(
      shortSecret,
      `{"action":"create","name":"later","scopes":["models:read"],"expiresDays":11}`,
      403,
      life
    )
    await f.expectKey(
      shortSecret,
      `{"action":"create","name":"sooner","scopes":["models:read"],"expiresDays":9}`,
      201,
      ""
    )
    await f.expectKey(shortSecret, keyAction("rotate", longer.id), 403, life)
    await f.expectKey(shortSecret, keyAction("rotate", sooner.id), 200, "")
    await f.expectKey(shortSecret, keyAction("set-scopes", longer.id, "models:read", "keys:read"), 403, life)
    await f.expectKey(shortSecret, keyAction("set-scopes", longer.id), 400, "validation_failed")
    await f.expectKey(shortSecret, `{"action":"set-scopes","keyId":"${longer.id}","scopes":[]}`, 200, "")
    await f.expectKey(shortSecret, keyAction("set-scopes", sooner.id, "models:read", "keys:read"), 200, "")
    await f.expectKey(shortSecret, keyAction("revoke", longer.id), 200, "")
    expect(secretOf(await f.expectKey(shortSecret, keyAction("rotate", short.id), 200, ""))).not.toBe(shortSecret)
    expect((await f.stored(short.id)).expiresAt).toBeDefined()
    await f.expectKey(foreverSecret, `{"action":"create","name":"never","scopes":["models:read"]}`, 201, "")
    await f.expectKey(foreverSecret, keyAction("rotate", forever.id), 200, "")
    const p = person("browser:x", ["keys:manage", "models:read"])
    const res = await f.asCaller(p, `{"action":"create","name":"p","scopes":["models:read"]}`)
    expect(res.status, res.body).toBe(201)
  })

  // A person's session goes through the same rules: what it holds is what its role gives.
  test("the rules hold for a session", async () => {
    const f = await keyFixture()
    const { key: wide } = await f.key("wide", 0, "keys:manage", "access:manage")
    const { key: small } = await f.key("small", 0, "models:read")
    const p = person("browser:x", ["keys:manage", "keys:read", "models:read"])
    for (const body of [
      `{"action":"create","name":"more","scopes":["access:manage"]}`,
      keyAction("rotate", wide.id),
      keyAction("revoke", wide.id),
      keyAction("set-scopes", wide.id, "models:read"),
      keyAction("set-scopes", small.id, "models:read", "access:manage")
    ]) {
      const a = await f.asCaller(p, body)
      expect(a.status, body).toBe(403)
      expect(a.body).toContain(EXCEEDS)
    }
    for (const body of [
      `{"action":"create","name":"mine","scopes":["keys:read"]}`,
      keyAction("set-scopes", small.id, "models:read", "keys:read"),
      keyAction("rotate", small.id),
      keyAction("revoke", small.id)
    ]) {
      const a = await f.asCaller(p, body)
      expect(a.status, `${body}: ${a.body}`).toBeLessThan(300)
    }
  })

  // What was true when a request was authenticated may not be true when its turn comes.
  test("a key change uses what the caller holds now", async () => {
    const f = await keyFixture()
    const { key: k } = await f.key("caller", 0, "keys:manage", "access:manage")
    const { key: other } = await f.key("other", 0, "keys:read")
    const stale: Principal = {
      kind: "api-key",
      id: k.id,
      name: "",
      permissions: ["keys:manage", "access:manage", "models:manage"]
    }
    let a = await f.asCaller(stale, `{"action":"create","name":"x","scopes":["models:manage"]}`)
    expect([a.status, a.code]).toEqual([403, EXCEEDS])
    await run(setAPIKeyScopes(f.st.sql, k.id, ["access:manage"]))
    a = await f.asCaller(stale, keyAction("rotate", other.id))
    expect([a.status, a.code]).toEqual([403, "insufficient_permissions"])
    await run(revokeAPIKey(f.st.sql, k.id))
    a = await f.asCaller(stale, `{"action":"create","name":"x","scopes":[]}`)
    expect([a.status, a.code]).toEqual([401, "invalid_api_key"])
  })

  // A person's role can change the same way.
  test("a key change uses the role the caller has now", async () => {
    const issuer = "https://lb.example.com/magic-link"
    const cfg: BrowserAccess = {
      provider: { kind: "direct", teamDomain: "", audience: "", registrations: [] },
      origin: "https://lb.example.com",
      permissions: []
    }
    const f = await keyFixture({ browser: (st, root) => new Browser(st, root, cfg) })
    await run(
      applyPolicy(f.st, {
        roles: [
          { name: "boss", description: "", permissions: ["access:manage", "keys:manage"] },
          { name: "small", description: "", permissions: ["keys:read"] }
        ],
        bindings: [
          binding({ kind: "email", role: "boss", email: "boss@example.com", issuer }),
          binding({ kind: "email", role: "small", email: "person@example.com", issuer })
        ],
        defaultRole: undefined
      })
    )
    const stale = person("browser:p", ["keys:manage", "keys:read"], {
      issuer,
      subject: "p",
      verifiedEmail: "person@example.com"
    })
    let a = await f.asCaller(stale, `{"action":"create","name":"x","scopes":["keys:read"]}`)
    expect([a.status, a.code]).toEqual([403, "insufficient_permissions"])
    const current = person("browser:b", ["keys:manage"], { issuer, subject: "b", verifiedEmail: "boss@example.com" })
    a = await f.asCaller(current, `{"action":"create","name":"y","scopes":["keys:manage"]}`)
    expect(a.status, a.body).toBe(201)
  })

  // Rotating another key takes it from whoever held it, so it can't be the last manager; the rotation
  // of your own key puts the new secret in your hand, so it can.
  test("a rotate cannot lock everyone out", async () => {
    const f = await keyFixture()
    const { key: only, secret: onlySecret } = await f.key("only", 0, "keys:manage", "access:manage")
    let a = await f.asCaller(HOST, keyAction("rotate", only.id))
    expect([a.status, a.code]).toEqual([409, "would_lock_out_admins"])
    expect((await f.stored(only.id)).keyHash).toBe(hashKey(onlySecret))
    const fresh = secretOf(await f.expectKey(onlySecret, keyAction("rotate", only.id), 200, ""))
    await f.expectKey(fresh, `{"action":"create","name":"proof","scopes":[]}`, 201, "")
    await f.key("second", 0, "access:manage")
    a = await f.asCaller(HOST, keyAction("rotate", only.id))
    expect(a.status, a.body).toBe(200)
  })

  // A key may revoke or narrow itself: that is how a leaked key is killed with itself.
  test("a key acting on itself", async () => {
    const f = await keyFixture()
    const { key: last, secret: lastSecret } = await f.key("last", 0, "keys:manage", "access:manage")
    await f.expectKey(lastSecret, keyAction("revoke", last.id), 409, "would_lock_out_admins")
    await f.key("other", 0, "access:manage")
    let out = await f.expectKey(
      lastSecret,
      keyAction("set-scopes", last.id, "keys:manage"),
      409,
      "would_lock_out_admins"
    )
    expect(out).toContain("remove access:manage from the API key you are using")
    out = await f.expectKey(lastSecret, keyAction("revoke", last.id), 200, "")
    expect(out).toContain(`"revokedAt"`)
    expect((await f.post(lastSecret, KEYS_ROUTE, `{"action":"create","name":"x","scopes":[]}`)).status).toBe(401)
    const { key: narrow, secret: narrowSecret } = await f.key("narrow", 0, "keys:manage", "keys:read", "models:read")
    await f.expectKey(narrowSecret, keyAction("set-scopes", narrow.id, "keys:manage", "keys:read"), 200, "")
    await f.expectKey(narrowSecret, keyAction("revoke", narrow.id), 200, "")
    const { key: self, secret: selfSecret } = await f.key("self", 0, "keys:manage")
    const fresh = secretOf(await f.expectKey(selfSecret, keyAction("rotate", self.id), 200, ""))
    expect((await f.post(selfSecret, KEYS_ROUTE, `{"action":"create","name":"x","scopes":[]}`)).status).toBe(401)
    await f.expectKey(fresh, `{"action":"create","name":"proof","scopes":[]}`, 201, "")
  })

  // The whole-machine callers hold every permission, so nothing they ask is refused.
  test("keys still work for first-run and host callers", async () => {
    const f = await keyFixture()
    await f.key("default", 0, ...DEFAULT_KEY_SCOPES)
    await f.key("full", 0, ...PERMISSIONS)
    const callers: Record<string, Principal> = {
      "environment key": HOST,
      "local session": person("local", PERMISSIONS),
      "no-auth page": person("no-auth", PERMISSIONS)
    }
    for (const [name, p] of Object.entries(callers)) {
      for (const scopes of [
        `["inference:chat","models:read"]`,
        JSON.stringify(DEFAULT_KEY_SCOPES),
        JSON.stringify(PERMISSIONS)
      ]) {
        const a = await f.asCaller(p, `{"action":"create","name":"connect","scopes":${scopes}}`)
        expect(a.status, `${name} creating ${scopes}: ${a.body}`).toBe(201)
      }
    }
    const p = person("browser:x", ["keys:manage", "inference:chat", "models:read"])
    let a = await f.asCaller(p, `{"action":"create","name":"c","scopes":["inference:chat","models:read"]}`)
    expect(a.status, a.body).toBe(201)
    a = await f.asCaller(p, `{"action":"create","name":"c","scopes":${JSON.stringify(DEFAULT_KEY_SCOPES)}}`)
    expect(a.status).toBe(403)
    expect(a.body).toContain("You can only grant permissions you hold")
  })

  // Which permission access management needs is read from the body. Only a clear test-policy gets by
  // on access:read. A body that can't be read isn't acted on, whichever key sends it.
  test("the access permission comes from a clear action", async () => {
    const f = await keyFixture()
    const { secret: reader } = await f.key("reader", 0, "access:read")
    const testPolicy = `{"action":"test-policy","identity":{"issuer":"https://id.example.com","subject":"someone"}}`
    expect((await f.post(reader, ACCESS_ROUTE, testPolicy)).status).toBe(409)
    for (const body of [
      `{"action":"disable"}`,
      `{"action":"remove-registration","registrationId":"x"}`,
      `{"action":"test-email-delivery","to":"someone@example.com"}`
    ]) {
      expect((await f.post(reader, ACCESS_ROUTE, body)).status, body).toBe(403)
    }
    for (const body of [`{"action":"test-policy"`, `{"action":7}`, `[]`, `not json`, `{"action":"test-policy","x":`]) {
      expect([400, 403], body).toContain((await f.post(reader, ACCESS_ROUTE, body)).status)
    }
  })

  // API keys with access:manage are managing principals too (lockout_test.go TestKeyLockout).
  test("key lockout", async () => {
    const f = await keyFixture()
    const { key: k1 } = await f.key("one", 0, "keys:manage", "access:manage")
    const { key: k2 } = await f.key("two", 0, "keys:manage", "access:manage")
    const { key: plain } = await f.key("plain", 0, "keys:manage")
    const { key: spare } = await f.key("spare", 0, "keys:manage", "access:manage")
    const asKey = (id: string): Principal => ({ kind: "api-key", id, name: "", permissions: PERMISSIONS })
    const want = async (p: Principal, body: string, status: number) => {
      const a = await f.asCaller(p, body)
      expect(a.status, `${body}: ${a.body}`).toBe(status)
      if (status === 409) expect(a.body).toContain(`"code":"would_lock_out_admins"`)
    }
    await want(asKey(spare.id), `{"action":"revoke","keyId":"${spare.id}"}`, 200)
    await want(asKey(k1.id), `{"action":"set-scopes","keyId":"${k1.id}","scopes":["keys:manage"]}`, 409)
    await want(asKey(k1.id), `{"action":"rotate","keyId":"${k1.id}"}`, 200)
    await want(asKey(k1.id), `{"action":"revoke","keyId":"${plain.id}"}`, 200)
    await want(HOST, `{"action":"revoke","keyId":"${k2.id}"}`, 200)
    await want(HOST, `{"action":"set-scopes","keyId":"${k1.id}","scopes":["keys:manage"]}`, 409)
    await want(HOST, `{"action":"revoke","keyId":"${k1.id}"}`, 409)
    await want(HOST, `{"action":"rotate","keyId":"${k1.id}"}`, 409)
    await want(asKey(k1.id), `{"action":"revoke","keyId":"${k1.id}"}`, 409)
    await want(
      HOST,
      `{"action":"set-scopes","keyId":"${k1.id}","scopes":["keys:manage","access:manage","models:read"]}`,
      200
    )
  })
})

describe("key API requests", () => {
  test("reads, refusals and request shapes", async () => {
    const f = await keyFixture()
    const { secret: reader } = await f.key("reader", 0, "keys:read")
    const listed = await f.post("", KEYS_ROUTE, `{"action":"create","name":"n","scopes":["models:read"]}`)
    expect(listed.status).toBe(201)
    expect(listed.headers.get("cache-control")).toBe("no-store")
    expect(Object.keys(JSON.parse(listed.body) as object)).toEqual(["key", "secret"])
    // GET lists them, without hashes, its keys sorted as Go writes a map.
    const got = await f.send(
      new Request("http://127.0.0.1" + KEYS_ROUTE, { headers: { authorization: "Bearer " + reader } })
    )
    expect(got.status).toBe(200)
    const keys = (JSON.parse(got.body) as { keys: Array<Record<string, unknown>> }).keys
    expect(keys.length).toBe(2)
    expect(Object.keys(keys[0] ?? {})).toEqual(["createdAt", "id", "lastRotatedAt", "name", "prefix", "scopes"])
    expect(got.body).not.toContain("keyHash")
    // keys:read is not keys:manage.
    expect((await f.post(reader, KEYS_ROUTE, `{"action":"create","name":"x","scopes":[]}`)).code).toBe(
      "insufficient_permissions"
    )
    // No credential that resolves: 401 in the management shape.
    const anon = await f.post("lb_nope", KEYS_ROUTE, `{}`)
    expect([anon.status, anon.body]).toEqual([
      401,
      `{"error":{"code":"invalid_api_key","message":"Authentication is required."}}\n`
    ])
    // Another method: a bare 405 with Allow.
    const put = await f.call(HOST, "PUT", KEYS_ROUTE, "{}")
    expect([put.status, put.body, put.headers.get("allow")]).toEqual([405, "", "GET, POST"])
    for (const body of [
      `{"action":"create","name":" ","scopes":[]}`,
      `{"action":"create","name":"${"x".repeat(129)}","scopes":[]}`,
      `{"action":"create","name":"x"}`,
      `{"action":"create","name":"x","scopes":[],"keyId":"k"}`,
      `{"action":"create","name":"x","scopes":[],"expiresDays":1.5}`,
      `{"action":"create","name":"x","scopes":[],"expiresDays":0}`,
      `{"action":"create","name":"x","scopes":[],"expiresDays":3651}`,
      `{"action":"create","name":"x","scopes":[],"expiresDays":"5"}`,
      `{"action":"create","name":"x","scopes":["nope"]}`,
      `{"action":"create","name":"x","scopes":[],"extra":1}`,
      `{"action":"create","name":"x","scopes":[],"Name":"y"}`,
      `{"action":"rotate","keyId":""}`,
      `{"action":"rotate","keyId":"k","name":"x"}`,
      `{"action":"revoke","keyId":"k","scopes":[]}`,
      `{"action":"nope"}`,
      `[]`,
      `"create"`
    ]) {
      const a = await f.post("", KEYS_ROUTE, body)
      expect([a.status, a.code], body).toEqual([400, "validation_failed"])
    }
    expect((await f.post("", KEYS_ROUTE, `{"action":"rotate","keyId":"key_missing"}`)).code).toBe("key_not_found")
    expect((await f.post("", KEYS_ROUTE, "{" + " ".repeat(64 * 1024) + "}")).code).toBe("payload_too_large")
    const made = await f.post("", KEYS_ROUTE, `{"action":"create","name":"later","scopes":[],"expiresDays":3650}`)
    expect(made.status).toBe(201)
    expect(JSON.parse(made.body).key.expiresAt).toBeString()
  })
})

// --- access -------------------------------------------------------------------------------------

const WIDE_ROLE = `{"name":"owner","description":"","permissions":["inference:chat","models:manage","keys:manage","keys:read","access:manage","access:read","system:manage"]}`
const ALL_ROLES = WIDE_ROLE + "," + CHAT_ROLE + "," + ADMIN_ROLE
const OWNER_BOUND = `{"kind":"email","role":"owner","email":"owner@example.test"}`
const OIDC = `{"kind":"oidc","id":"other","name":"Other","issuer":"https://idp.example.test","clientId":"x","clientAuthentication":{"kind":"none"}}`
const MAIL_CONFIG = `{"host":"smtp.example.test","port":587,"security":"starttls","authentication":{"kind":"none"},"from":"x@example.test"}`

/** accessFixture: a bare key fixture with an owner key holding everything. */
const bareAccessFixture = async () => {
  const f = await keyFixture()
  const { secret: owner } = await f.key("owner", 0, ...PERMISSIONS)
  const stateOf = async () => {
    const res = await f.call(HOST, "GET", ACCESS_ROUTE)
    return JSON.parse(res.body) as Record<string, unknown>
  }
  const state = async () => {
    const v = await stateOf()
    const rev = typeof v["policyRevision"] === "string" ? v["policyRevision"] : "none"
    return rev + JSON.stringify(v["config"]) + JSON.stringify(v["users"]) + JSON.stringify(v["emailDelivery"])
  }
  const revision = async () => {
    const v = await stateOf()
    return typeof v["policyRevision"] === "string" ? `"${v["policyRevision"]}"` : "null"
  }
  return { ...f, owner, state, stateOf, revision }
}

/** newAccessFixture: a provider, a policy, and managed people, set up by the owner key. */
const accessFixture = async () => {
  const f = await bareAccessFixture()
  await f.access(f.owner, CONFIGURE_CLOUDFLARE, 200, "")
  await f.access(f.owner, policyRequest("null", ALL_ROLES, OWNER_BOUND, "null"), 200, "")
  await f.access(f.owner, `{"action":"invite-user","email":"wide@example.test","roles":["owner"]}`, 201, "")
  await f.access(f.owner, `{"action":"invite-user","email":"small@example.test","roles":["chat"]}`, 201, "")
  return f
}

describe("access authority", () => {
  test("access changes stay within the caller", async () => {
    const f = await accessFixture()
    const { secret: delegate } = await f.key("delegate", 0, "access:manage", "access:read")
    const before = await f.state()
    const rev = await f.revision()
    const narrowOwner = ALL_ROLES.replace(
      WIDE_ROLE,
      `{"name":"owner","description":"","permissions":["inference:chat"]}`
    )
    const cases: Record<string, string> = {
      "bind a domain to a wider role": policyRequest(
        rev,
        ALL_ROLES,
        OWNER_BOUND + `,{"kind":"email-domain","role":"owner","domain":"stranger.test"}`,
        "null"
      ),
      "bind an email to a wider role": policyRequest(
        rev,
        ALL_ROLES,
        OWNER_BOUND + `,{"kind":"email","role":"owner","email":"mine@example.test"}`,
        "null"
      ),
      "bind a subject to a wider role": policyRequest(
        rev,
        ALL_ROLES,
        OWNER_BOUND + `,{"kind":"subject","role":"owner","issuer":"https://idp.example.test","subject":"me"}`,
        "null"
      ),
      "make a wider role the default": policyRequest(rev, ALL_ROLES, OWNER_BOUND, `"owner"`),
      "add to a role past itself": policyRequest(
        rev,
        ALL_ROLES.replace(CHAT_ROLE, `{"name":"chat","description":"","permissions":["inference:chat","keys:manage"]}`),
        OWNER_BOUND,
        "null"
      ),
      "create a role wider than itself": policyRequest(
        rev,
        ALL_ROLES + `,{"name":"mine","description":"","permissions":["keys:manage"]}`,
        OWNER_BOUND,
        "null"
      ),
      "remove a wider binding": policyRequest(
        rev,
        ALL_ROLES,
        `{"kind":"email","role":"admin","email":"mine@example.test"}`,
        "null"
      ),
      "narrow a wider role": policyRequest(
        rev,
        narrowOwner,
        OWNER_BOUND + `,{"kind":"email","role":"admin","email":"mine@example.test"}`,
        "null"
      ),
      "move a binding off a wider role": policyRequest(
        rev,
        ALL_ROLES,
        `{"kind":"email","role":"admin","email":"owner@example.test"}`,
        "null"
      ),
      "clear the policy": `{"action":"clear-policy","expectedPolicyRevision":${rev}}`,
      "invite with a wider role": `{"action":"invite-user","email":"mine@example.test","roles":["owner"]}`,
      "give a person a wider role": `{"action":"replace-user-roles","email":"small@example.test","roles":["owner"]}`,
      "re-role a wider person": `{"action":"replace-user-roles","email":"wide@example.test","roles":["admin"]}`,
      "disable a wider person": `{"action":"disable-user","email":"wide@example.test"}`,
      "enable a wider person": `{"action":"enable-user","email":"wide@example.test"}`,
      "remove a wider person": `{"action":"remove-user","email":"wide@example.test"}`,
      "register a provider": `{"action":"upsert-oidc","registration":${OIDC},"origin":"https://lb.example.test","permissions":[]}`,
      "replace the provider": CONFIGURE_CLOUDFLARE,
      "remove a registration": `{"action":"remove-registration","registrationId":"google"}`,
      "turn off sign-in": `{"action":"disable"}`,
      "point email delivery elsewhere": `{"action":"configure-email-delivery","config":${MAIL_CONFIG}}`,
      "turn off email delivery": `{"action":"disable-email-delivery"}`
    }
    for (const [name, body] of Object.entries(cases)) {
      const a = await f.post(delegate, ACCESS_ROUTE, body)
      expect([a.status, a.code], `${name}: ${a.body}`).toEqual([403, EXCEEDS])
      expect(await f.state(), name).toBe(before)
    }
    expect(fs.existsSync(join(f.root, "email-delivery.json"))).toBe(false)
  })

  test("access changes within the caller still work", async () => {
    const f = await accessFixture()
    const { secret: delegate } = await f.key("delegate", 0, "access:manage", "access:read", "inference:chat")
    const withBinding = OWNER_BOUND + `,{"kind":"email","role":"chat","email":"mine@example.test"}`
    await f.access(delegate, policyRequest(await f.revision(), ALL_ROLES, withBinding, "null"), 200, "")
    await f.access(
      delegate,
      policyRequest(
        await f.revision(),
        ALL_ROLES + `,{"name":"mine","description":"","permissions":["inference:chat"]}`,
        withBinding,
        "null"
      ),
      200,
      ""
    )
    await f.access(
      delegate,
      policyRequest(
        await f.revision(),
        ALL_ROLES + `,{"name":"mine","description":"changed words","permissions":["inference:chat"]}`,
        withBinding,
        `"chat"`
      ),
      200,
      ""
    )
    await f.access(delegate, policyRequest(await f.revision(), ALL_ROLES, withBinding, "null"), 200, "")
    await f.access(delegate, `{"action":"invite-user","email":"new@example.test","roles":["chat"]}`, 201, "")
    await f.access(
      delegate,
      `{"action":"replace-user-roles","email":"small@example.test","roles":["chat","admin"]}`,
      200,
      ""
    )
    await f.access(delegate, `{"action":"disable-user","email":"small@example.test"}`, 200, "")
    await f.access(delegate, `{"action":"enable-user","email":"small@example.test"}`, 200, "")
    await f.access(delegate, `{"action":"remove-user","email":"small@example.test"}`, 200, "")
    await f.access(delegate, `{"action":"disable-user","email":"nobody@example.test"}`, 404, "managed_user_not_found")
    await f.access(
      delegate,
      `{"action":"invite-user","email":"x@example.test","roles":["missing"]}`,
      400,
      "role_not_found"
    )
    await f.access(
      f.owner,
      `{"action":"upsert-oidc","registration":${OIDC},"origin":"https://lb.example.test","permissions":["inference:chat"]}`,
      200,
      ""
    )
    await f.access(f.owner, `{"action":"configure-email-delivery","config":${MAIL_CONFIG}}`, 200, "")
    await f.access(f.owner, `{"action":"disable-email-delivery"}`, 200, "")
    await f.access(f.owner, `{"action":"disable"}`, 200, "")
  })

  test("re-roling needs the new role", async () => {
    const f = await accessFixture()
    const { secret: delegate } = await f.key("delegate", 0, "access:manage", "access:read", "inference:chat")
    await f.access(
      delegate,
      `{"action":"replace-user-roles","email":"small@example.test","roles":["owner"]}`,
      403,
      EXCEEDS
    )
    await f.access(
      delegate,
      `{"action":"replace-user-roles","email":"small@example.test","roles":["admin","chat"]}`,
      200,
      ""
    )
  })

  test("a removed person is not found", async () => {
    const f = await accessFixture()
    const { secret: delegate } = await f.key("delegate", 0, "access:manage", "access:read", "inference:chat")
    await f.access(
      f.owner,
      policyRequest(
        await f.revision(),
        ALL_ROLES,
        OWNER_BOUND + `,{"kind":"email","role":"owner","email":"gone@example.test"}`,
        "null"
      ),
      200,
      ""
    )
    await f.access(f.owner, `{"action":"invite-user","email":"gone@example.test","roles":["chat"]}`, 201, "")
    await f.access(f.owner, `{"action":"remove-user","email":"gone@example.test"}`, 200, "")
    await f.access(delegate, `{"action":"disable-user","email":"gone@example.test"}`, 404, "managed_user_not_found")
  })

  test("a role edit needs both sides", async () => {
    const f = await accessFixture()
    const { secret: delegate } = await f.key("delegate", 0, "access:manage", "access:read", "inference:chat")
    const withAdmin = OWNER_BOUND + `,{"kind":"email","role":"admin","email":"mine@example.test"}`
    await f.access(f.owner, policyRequest(await f.revision(), ALL_ROLES, withAdmin, "null"), 200, "")
    const before = await f.state()
    await f.access(
      delegate,
      policyRequest(
        await f.revision(),
        ALL_ROLES.replace(CHAT_ROLE, `{"name":"chat","description":"","permissions":["inference:chat","keys:manage"]}`),
        withAdmin,
        "null"
      ),
      403,
      EXCEEDS
    )
    await f.access(
      delegate,
      policyRequest(
        await f.revision(),
        ALL_ROLES.replace(WIDE_ROLE, `{"name":"owner","description":"","permissions":["inference:chat"]}`),
        withAdmin,
        "null"
      ),
      403,
      EXCEEDS
    )
    expect(await f.state()).toBe(before)
    await f.access(
      delegate,
      policyRequest(
        await f.revision(),
        ALL_ROLES.replace(CHAT_ROLE, `{"name":"chat","description":"","permissions":["access:read"]}`),
        withAdmin,
        "null"
      ),
      200,
      ""
    )
  })

  test("a sign-in change needs the provider-wide permissions", async () => {
    const f = await bareAccessFixture()
    await f.access(
      f.owner,
      CONFIGURE_CLOUDFLARE.replace(`"permissions":["inference:chat"]`, `"permissions":["models:manage"]`),
      200,
      ""
    )
    await f.access(
      f.owner,
      policyRequest(
        "null",
        CHAT_ROLE + "," + ADMIN_ROLE,
        `{"kind":"email","role":"admin","email":"mine@example.test"}`,
        "null"
      ),
      200,
      ""
    )
    const { secret: delegate } = await f.key("delegate", 0, "access:manage", "access:read", "inference:chat")
    await f.access(delegate, CONFIGURE_CLOUDFLARE, 403, EXCEEDS)
    const { secret: wider } = await f.key("wider", 0, "access:manage", "access:read", "inference:chat", "models:manage")
    await f.access(wider, CONFIGURE_CLOUDFLARE, 200, "")
  })

  test("access counts everything a person resolves to", async () => {
    const f = await accessFixture()
    const { secret: delegate } = await f.key("delegate", 0, "access:manage", "access:read", "inference:chat")
    for (const bindings of [
      OWNER_BOUND + `,{"kind":"email","role":"owner","email":"small@example.test"}`,
      OWNER_BOUND + `,{"kind":"email-domain","role":"owner","domain":"example.test"}`
    ]) {
      await f.access(f.owner, policyRequest(await f.revision(), ALL_ROLES, bindings, "null"), 200, "")
      await f.access(delegate, `{"action":"disable-user","email":"small@example.test"}`, 403, EXCEEDS)
      await f.access(f.owner, policyRequest(await f.revision(), ALL_ROLES, OWNER_BOUND, "null"), 200, "")
    }
    await f.access(f.owner, policyRequest(await f.revision(), ALL_ROLES, OWNER_BOUND, `"owner"`), 200, "")
    await f.access(delegate, `{"action":"disable-user","email":"small@example.test"}`, 403, EXCEEDS)
    await f.access(delegate, policyRequest(await f.revision(), ALL_ROLES, OWNER_BOUND, `"chat"`), 403, EXCEEDS)
    await f.access(f.owner, policyRequest(await f.revision(), ALL_ROLES, OWNER_BOUND, "null"), 200, "")
    await f.access(delegate, `{"action":"disable-user","email":"small@example.test"}`, 200, "")
  })

  test("a policy and the provider-wide permissions", async () => {
    const f = await bareAccessFixture()
    await f.access(
      f.owner,
      CONFIGURE_CLOUDFLARE.replace(
        `"permissions":["inference:chat"]`,
        `"permissions":["inference:chat","models:manage"]`
      ),
      200,
      ""
    )
    const { secret: delegate } = await f.key("delegate", 0, "access:manage", "access:read", "inference:chat")
    const first = policyRequest(
      "null",
      CHAT_ROLE + "," + ADMIN_ROLE,
      `{"kind":"email","role":"admin","email":"mine@example.test"}`,
      "null"
    )
    await f.access(delegate, first, 403, EXCEEDS)
    await f.access(f.owner, first, 200, "")
    const { secret: narrow } = await f.key("narrow", 0, "access:manage", "access:read", "inference:chat")
    await f.access(narrow, `{"action":"clear-policy","expectedPolicyRevision":${await f.revision()}}`, 403, EXCEEDS)
    const { secret: signIn } = await f.key(
      "sign-in",
      0,
      "access:manage",
      "access:read",
      "inference:chat",
      "models:manage"
    )
    await f.access(
      signIn,
      CONFIGURE_CLOUDFLARE.replace(`"permissions":["inference:chat"]`, `"permissions":["system:manage"]`),
      403,
      EXCEEDS
    )
    await f.access(
      signIn,
      CONFIGURE_CLOUDFLARE.replace(`"permissions":["inference:chat"]`, `"permissions":["models:manage"]`),
      200,
      ""
    )
  })

  test("an access change uses what the caller holds now", async () => {
    const f = await accessFixture()
    const { key: k } = await f.key("caller", 0, "access:manage", "access:read")
    const stale: Principal = { kind: "api-key", id: k.id, name: "", permissions: PERMISSIONS }
    let a = await f.asCaller(stale, `{"action":"disable"}`, ACCESS_ROUTE)
    expect([a.status, a.code]).toEqual([403, EXCEEDS])
    await run(setAPIKeyScopes(f.st.sql, k.id, ["access:read"]))
    a = await f.asCaller(stale, `{"action":"disable"}`, ACCESS_ROUTE)
    expect([a.status, a.code]).toEqual([403, "insufficient_permissions"])
    await run(revokeAPIKey(f.st.sql, k.id))
    a = await f.asCaller(stale, `{"action":"disable"}`, ACCESS_ROUTE)
    expect([a.status, a.code]).toEqual([401, "invalid_api_key"])
  })

  test("access reports what is not bound", async () => {
    const f = await accessFixture()
    expect((await f.stateOf())["unboundBindings"]).toBeUndefined()
    await run(f.st.sql.unsafe(`DELETE FROM go_binding_issuers`))
    expect((await f.stateOf())["unboundBindings"]).toBe(1)
    await run(disableAccess(f.root))
    expect((await f.stateOf())["unboundBindings"]).toBeUndefined()
  })

  test("addresses name their provider", async () => {
    const f = await bareAccessFixture()
    const a = "https://a.example.test"
    const b = "https://b.example.test"
    const unnamed = `{"kind":"email","role":"admin","email":"me@example.test"}`
    const onDomain = `{"kind":"email-domain","role":"chat","domain":"example.test"}`
    const oidcAt = (id: string, issuer: string) =>
      `{"action":"upsert-oidc","registration":{"kind":"oidc","id":"${id}","name":"P","issuer":"${issuer}","clientId":"x","clientAuthentication":{"kind":"none"}},"origin":"https://lb.example.test","permissions":["inference:chat"]}`
    const roles = CHAT_ROLE + "," + ADMIN_ROLE
    await f.access(f.owner, policyRequest("null", roles, unnamed, "null"), 409, "provider_not_configured")
    const named = `{"kind":"email","role":"admin","email":"me@example.test","issuer":"${a}"}`
    await f.access(f.owner, policyRequest("null", roles, named, "null"), 409, "provider_not_configured")
    await f.access(
      f.owner,
      `{"action":"invite-user","email":"x@example.test","roles":["chat"],"issuer":"${a}"}`,
      409,
      "provider_not_configured"
    )
    await f.access(f.owner, oidcAt("a", a), 200, "")
    let out = await f.access(f.owner, policyRequest("null", roles, unnamed + "," + onDomain, "null"), 200, "")
    expect(out.split(`"issuer":"${a}"`).length - 1).toBe(2)
    out = await f.access(f.owner, `{"action":"invite-user","email":"first@example.test","roles":["chat"]}`, 201, "")
    expect(out).toContain(`"issuer":"${a}"`)
    await f.access(
      f.owner,
      policyRequest(
        await f.revision(),
        roles,
        unnamed + `,{"kind":"email","role":"chat","email":"y@example.test","issuer":"${b}"}`,
        "null"
      ),
      400,
      "issuer_unknown"
    )
    await f.access(
      f.owner,
      `{"action":"invite-user","email":"x@example.test","roles":["chat"],"issuer":"${b}"}`,
      400,
      "issuer_unknown"
    )
    await f.access(f.owner, oidcAt("b", b), 200, "")
    out = await f.access(
      f.owner,
      policyRequest(
        await f.revision(),
        roles,
        named + `,{"kind":"email","role":"chat","email":"new@example.test"}`,
        "null"
      ),
      400,
      "issuer_required"
    )
    expect(out).toContain(a)
    expect(out).toContain(b)
    expect(out).toContain("new@example.test")
    out = await f.access(
      f.owner,
      policyRequest(
        await f.revision(),
        roles,
        named + `,{"kind":"email","role":"chat","email":"Mixed@Example.TEST"}`,
        "null"
      ),
      400,
      "issuer_required"
    )
    expect(out).toContain("A binding for mixed@example.test must name")
    out = await f.access(
      f.owner,
      `{"action":"invite-user","email":"x@example.test","roles":["chat"]}`,
      400,
      "issuer_required"
    )
    expect(out).toContain(a)
    expect(out).toContain(b)
    await f.access(
      f.owner,
      `{"action":"invite-user","email":"x@example.test","roles":["chat"],"issuer":"${b}"}`,
      201,
      ""
    )
    await f.access(
      f.owner,
      policyRequest(
        await f.revision(),
        roles,
        named +
          `,{"kind":"email-domain","role":"chat","domain":"example.test","issuer":"${a}"},{"kind":"email","role":"chat","email":"both@example.test","issuer":"${a}"},{"kind":"email","role":"chat","email":"both@example.test","issuer":"${b}"}`,
        "null"
      ),
      200,
      ""
    )
    const me = person("browser:me", PERMISSIONS, { issuer: b, subject: "me", verifiedEmail: "starter@example.test" })
    const res = await f.asCaller(
      me,
      policyRequest(
        await f.revision(),
        roles,
        named + `,{"kind":"email","role":"admin","email":"starter@example.test"}`,
        "null"
      ),
      ACCESS_ROUTE
    )
    expect(res.status, res.body).toBe(200)
    expect(res.body).toContain(`"email":"starter@example.test","issuer":"${b}"`)
    await f.access(f.owner, `{"action":"remove-registration","registrationId":"b"}`, 200, "")
    const state = JSON.parse((await f.call(me, "GET", ACCESS_ROUTE)).body) as {
      policy: unknown
      policyRevision: string
    }
    const policy = JSON.stringify(state.policy)
    expect(policy).toContain(b)
    await f.access(
      f.owner,
      `{"action":"apply-policy","expectedPolicyRevision":"${state.policyRevision}","policy":${policy}}`,
      200,
      ""
    )
  })

  test("sign-in changes cannot lock everyone out", async () => {
    const f = await keyFixture()
    const want = async (p: Principal, body: string, status: number, code: string) => {
      const r = await f.asCaller(p, body, ACCESS_ROUTE)
      expect(r.status, `${body}: ${r.body}`).toBe(status)
      expect(r.body).toContain(code)
    }
    const a = "https://a.example.test"
    const b = "https://b.example.test"
    const reg = (id: string, issuer: string) =>
      `{"action":"upsert-oidc","registration":{"kind":"oidc","id":"${id}","name":"P","issuer":"${issuer}","clientId":"x","clientAuthentication":{"kind":"none"}},"origin":"https://lb.example.test","permissions":["inference:chat"]}`
    const lockedOut = "would_lock_out_admins"
    await want(HOST, reg("a", a), 200, "")
    await want(HOST, reg("b", b), 200, "")
    await want(
      HOST,
      policyRequest(
        "null",
        CHAT_ROLE + "," + ADMIN_ROLE,
        `{"kind":"email","role":"admin","email":"me@example.test","issuer":"${a}"}`,
        "null"
      ),
      200,
      ""
    )
    await want(HOST, `{"action":"remove-registration","registrationId":"a"}`, 409, lockedOut)
    await want(HOST, reg("a", "https://moved.example.test"), 409, lockedOut)
    await want(HOST, CONFIGURE_CLOUDFLARE, 409, lockedOut)
    await want(HOST, `{"action":"disable"}`, 409, lockedOut)
    expect(issuersOf(await run(loadAccess(f.root))).length).toBe(2)
    await want(HOST, `{"action":"remove-registration","registrationId":"b"}`, 200, "")
    await want(HOST, `{"action":"remove-registration","registrationId":"a"}`, 409, lockedOut)
    await f.key("spare", 0, "access:manage")
    await want(HOST, reg("b", b), 200, "")
    await want(HOST, `{"action":"remove-registration","registrationId":"a"}`, 200, "")
    await want(HOST, `{"action":"disable"}`, 200, "")
  })

  test("a sign-in change cannot lock out the caller", async () => {
    const f = await keyFixture()
    const a = "https://a.example.test"
    const b = "https://b.example.test"
    const me = person("browser:me", PERMISSIONS, { issuer: a, subject: "me", verifiedEmail: "me@example.test" })
    const reg = (id: string, issuer: string) =>
      `{"action":"upsert-oidc","registration":{"kind":"oidc","id":"${id}","name":"P","issuer":"${issuer}","clientId":"x","clientAuthentication":{"kind":"none"}},"origin":"https://lb.example.test","permissions":["inference:chat"]}`
    for (const body of [
      reg("a", a),
      reg("b", b),
      policyRequest(
        "null",
        CHAT_ROLE + "," + ADMIN_ROLE,
        `{"kind":"email","role":"admin","email":"me@example.test","issuer":"${a}"},{"kind":"email","role":"admin","email":"other@example.test","issuer":"${b}"}`,
        "null"
      )
    ]) {
      const r = await f.asCaller(HOST, body, ACCESS_ROUTE)
      expect(r.status, r.body).toBe(200)
    }
    let r = await f.asCaller(me, `{"action":"remove-registration","registrationId":"a"}`, ACCESS_ROUTE)
    expect(r.status).toBe(409)
    expect(r.body).toContain("would_lock_out_admins")
    expect(r.body).toContain("your own access management")
    r = await f.asCaller(HOST, `{"action":"remove-registration","registrationId":"a"}`, ACCESS_ROUTE)
    expect(r.status, r.body).toBe(200)
  })
})

describe("access lockout", () => {
  // lockout_test.go TestAccessLockout, without the audit lines (the gateway's middleware writes them).
  test("access lockout", async () => {
    const f = await keyFixture()
    const browser = (email: string): Principal => ({
      kind: "browser-session",
      id: "browser:" + (email.split("@")[0] ?? "") + "-hash",
      name: email,
      permissions: PERMISSIONS,
      identity: { issuer: "https://team.cloudflareaccess.com", subject: email, verifiedEmail: email }
    })
    const owner = browser("owner@example.com")
    const second = browser("second@example.com")
    const want = async (p: Principal, body: string, status: number, code: string) => {
      const r = await f.asCaller(p, body, ACCESS_ROUTE)
      expect(r.status, `${body}: ${r.body}`).toBe(status)
      if (code !== "") expect(r.body).toContain(`"code":"${code}"`)
      return r
    }
    const revision = async () => {
      const v = JSON.parse((await f.call(HOST, "GET", ACCESS_ROUTE)).body) as { policyRevision: string | null }
      return v.policyRevision === null ? "null" : `"${v.policyRevision}"`
    }
    const policy = (admin: string) =>
      `{"roles":[{"name":"admin","description":"","permissions":["access:read","access:manage"]},{"name":"chat","description":"","permissions":["inference:chat"]}],` +
      `"bindings":[{"kind":"email","role":"admin","email":"${admin}"}],"defaultRole":null}`
    await want(
      HOST,
      `{"action":"configure-cloudflare","provider":{"kind":"cloudflare-access","teamDomain":"team.cloudflareaccess.com","audience":"aud"},"origin":"https://lb.example.com","permissions":["inference:chat"]}`,
      200,
      ""
    )
    await want(
      HOST,
      `{"action":"apply-policy","policy":${policy("owner@example.com")},"expectedPolicyRevision":null}`,
      200,
      ""
    )
    await want(HOST, `{"action":"invite-user","email":"owner@example.com","roles":["admin"]}`, 201, "")
    await want(HOST, `{"action":"invite-user","email":"second@example.com","roles":["chat"]}`, 201, "")
    await want(owner, `{"action":"disable-user","email":"Owner@Example.com"}`, 409, "would_lock_out_admins")
    await want(owner, `{"action":"remove-user","email":"owner@example.com"}`, 409, "would_lock_out_admins")
    await want(
      owner,
      `{"action":"apply-policy","policy":${policy("second@example.com")},"expectedPolicyRevision":${await revision()}}`,
      200,
      ""
    )
    await want(
      owner,
      `{"action":"replace-user-roles","email":"owner@example.com","roles":["chat"]}`,
      409,
      "would_lock_out_admins"
    )
    await want(second, `{"action":"replace-user-roles","email":"owner@example.com","roles":["chat"]}`, 200, "")
    await want(owner, `{"action":"enable-user","email":"owner@example.com"}`, 200, "")
    await want(HOST, `{"action":"disable-user","email":"second@example.com"}`, 409, "would_lock_out_admins")
    await want(HOST, `{"action":"remove-user","email":"second@example.com"}`, 409, "would_lock_out_admins")
    await want(
      HOST,
      `{"action":"apply-policy","policy":{"roles":[{"name":"chat","description":"","permissions":["inference:chat"]}],"bindings":[],"defaultRole":"chat"},"expectedPolicyRevision":${await revision()}}`,
      400,
      ""
    )
    await want(HOST, `{"action":"clear-policy","expectedPolicyRevision":${await revision()}}`, 409, "policy_conflict")
    await want(HOST, `{"action":"remove-user","email":"owner@example.com"}`, 200, "")
    await want(
      HOST,
      `{"action":"apply-policy","policy":${policy("third@example.com")},"expectedPolicyRevision":${await revision()}}`,
      200,
      ""
    )
    await want(HOST, `{"action":"remove-user","email":"second@example.com"}`, 200, "")
    await want(
      HOST,
      `{"action":"clear-policy","expectedPolicyRevision":${await revision()}}`,
      409,
      "would_lock_out_admins"
    )
  })

  // policy_lockout_test.go: the API answers the plain sentence, which is what Admin shows.
  test("a policy nobody could manage access with is explained", async () => {
    const f = await keyFixture()
    const { secret } = await f.key("admin", 0, "access:read", "access:manage")
    const policy = `{"roles":[{"name":"chat","description":"Chat","permissions":["inference:chat"]}],"bindings":[{"kind":"email","role":"chat","email":"owner@example.com"}],"defaultRole":null}`
    const r = await f.post(
      secret,
      ACCESS_ROUTE,
      `{"action":"apply-policy","policy":${policy},"expectedPolicyRevision":null}`
    )
    expect(r.status).toBe(400)
    expect(r.code).toBe("validation_failed")
    expect(JSON.parse(r.body).error.message).toBe(POLICY_LOCKOUT_MESSAGE)
  })
})

describe("email delivery", () => {
  // email_unreadable_test.go
  test("an unreadable email file is said as such", async () => {
    const f = await keyFixture()
    await f.access("", CONFIGURE_CLOUDFLARE, 200, "")
    await f.access(
      "",
      policyRequest(
        "null",
        CHAT_ROLE + "," + ADMIN_ROLE,
        `{"kind":"email","role":"admin","email":"owner@example.test"}`,
        "null"
      ),
      200,
      ""
    )
    const actions: Record<string, string> = {
      "upsert-magic-link": `{"action":"upsert-magic-link","registration":{"kind":"magic-link","id":"email","name":"Email"},"origin":"https://lb.example.test","permissions":["inference:chat"]}`,
      "invite-user": `{"action":"invite-user","email":"friend@example.test","roles":["chat"],"sendEmail":true}`,
      "test-email-delivery": `{"action":"test-email-delivery","to":"friend@example.test"}`
    }
    for (const [name, body] of Object.entries(actions)) {
      const r = await f.post("", ACCESS_ROUTE, body)
      expect([r.status, r.code], name).toEqual([409, "email_delivery_not_configured"])
    }
    fs.writeFileSync(join(f.root, "email-delivery.json"), "{", { mode: 0o600 })
    const why = "Invalid email-delivery.json. Configure email delivery again with the LocalBase CLI."
    for (const [name, body] of Object.entries(actions)) {
      const r = await f.post("", ACCESS_ROUTE, body)
      expect([r.status, r.code], name).toEqual([409, "email_delivery_unreadable"])
      expect(r.body).toContain(why)
    }
  })

  test("configuring delivery, and what an unchanged save marks", async () => {
    const f = await keyFixture()
    let r = await f.post("", ACCESS_ROUTE, `{"action":"configure-email-delivery","config":${MAIL_CONFIG}}`)
    expect([r.status, r.unchanged]).toEqual([200, false])
    expect(JSON.parse(r.body)).toEqual({
      emailDelivery: {
        authentication: "none",
        from: "x@example.test",
        host: "smtp.example.test",
        port: 587,
        security: "starttls"
      },
      restartRequired: false
    })
    r = await f.post("", ACCESS_ROUTE, `{"action":"configure-email-delivery","config":${MAIL_CONFIG}}`)
    expect([r.status, r.unchanged]).toEqual([200, true])
    r = await f.post("", ACCESS_ROUTE, `{"action":"disable-email-delivery"}`)
    expect([r.status, r.body, r.unchanged]).toEqual([
      200,
      `{"emailDeliveryDisabled":true,"restartRequired":false}\n`,
      false
    ])
    r = await f.post("", ACCESS_ROUTE, `{"action":"disable-email-delivery"}`)
    expect([r.body, r.unchanged]).toEqual([`{"emailDeliveryDisabled":false,"restartRequired":false}\n`, true])
    // An unknown field inside the configuration is refused, as Go's strict decoder refuses it.
    r = await f.post(
      "",
      ACCESS_ROUTE,
      `{"action":"configure-email-delivery","config":${MAIL_CONFIG.replace(`"from"`, `"extra":1,"from"`)}}`
    )
    expect([r.status, r.code]).toEqual([400, "validation_failed"])
  })
})

describe("access requests", () => {
  test("shapes the API refuses", async () => {
    const f = await keyFixture()
    for (const body of [
      `{"action":"disable","x":1}`,
      `{"action":"disable","Action":"disable"}`,
      `{"action":"remove-registration","registrationId":""}`,
      `{"action":"remove-registration","registrationId":null}`,
      `{"action":"test-email-delivery","to":"not an address"}`,
      `{"action":"invite-user","email":"x@example.test","roles":[]}`,
      `{"action":"replace-user-roles","email":"x@example.test"}`,
      `{"action":"apply-policy","policy":{"roles":[],"bindings":[],"defaultRole":null}}`,
      `{"action":"apply-policy","expectedPolicyRevision":"abc","policy":{"roles":[],"bindings":[],"defaultRole":null}}`,
      `{"action":"clear-policy"}`,
      `{"action":"test-policy","identity":{"issuer":"https://x.test","subject":""}}`,
      `{"action":"test-policy","identity":{"issuer":"https://x.test","subject":"s","extra":1}}`,
      `{"action":"configure-cloudflare","provider":{"kind":"cloudflare-access","teamDomain":"team.cloudflareaccess.com","audience":"aud"},"origin":"https://lb.example.test/","permissions":[]}`,
      `{"action":"configure-cloudflare","provider":{"kind":"cloudflare-access","teamDomain":"team.cloudflareaccess.com","audience":"aud"},"origin":"https://lb.example.test"}`,
      `{"action":"upsert-oidc","registration":${OIDC.replace(`"kind":"oidc"`, `"kind":"magic-link"`)},"origin":"https://lb.example.test","permissions":[]}`,
      `{"action":"nope"}`
    ]) {
      const r = await f.post("", ACCESS_ROUTE, body)
      expect([r.status, r.code], body).toEqual([400, "validation_failed"])
    }
    // A clear of no policy: null is the revision, and it changes nothing.
    const r = await f.post("", ACCESS_ROUTE, `{"action":"clear-policy","expectedPolicyRevision":null}`)
    expect([r.status, r.body, r.unchanged]).toEqual([
      200,
      `{"cleared":false,"policyRevision":null,"restartRequired":false}\n`,
      true
    ])
    // The GET's members, in Go's map order.
    const got = await f.call(HOST, "GET", ACCESS_ROUTE)
    expect(got.body).toBe(
      `{"config":null,"emailDelivery":null,"policy":null,"policyRevision":null,"roles":[],"users":[]}\n`
    )
  })
})
