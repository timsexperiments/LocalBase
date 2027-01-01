// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Every administration change and refusal is on record, once, by who and to what, and never with a secret. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { HttpServerResponse } from "effect/http"
import { join } from "node:path"
import { PERMISSIONS } from "../../../src/auth/auth.ts"
import { auditedRoute } from "../../../src/gateway/audit.ts"
import { routeSpecs } from "../../../src/gateway/table.ts"
import {
  auditActorLabel,
  CHANGE_AUDIT_ACTORS,
  CHANGE_AUDIT_BURST,
  CHANGE_AUDIT_EVERY_MS,
  ChangeLimiter
} from "../../../src/shared/changeLog.ts"
import { LOCAL_PATH_IMPORTS_KEY } from "../../../src/store/settings.ts"
import { removeDir, tempDir } from "../../fixture.ts"
import { writeMoEGGUF } from "../../placement/placementtest.ts"
import {
  access,
  ACCESS,
  ADMIN_ROLE,
  applyPolicy,
  bindDomain,
  bindEmail,
  CHAT_ROLE,
  cloudflare,
  emailDelivery,
  KEYS,
  oidc,
  revokeKey,
  rotateKey,
  setScopes
} from "../admin/admin.ts"
import { type Answer, CHAT_MODEL, chatBody, type Gateway, newGateway, person, waitFor } from "../gatewaytest.ts"

const MODELS = "/_localbase/model-management"
const BACKEND = "/_localbase/model-backend"
const IMPORTS = "/_localbase/model-imports"
const DEFAULTS = "/_localbase/default-chat-models"
const MODEL = `/_localbase/models/${CHAT_MODEL}`

test("a route that takes changes is audited, or is listed here with its reason", () => {
  const elsewhere: Readonly<Record<string, string>> = {
    "/_localbase/models/{model_id...}": "placement and unload are audited by auditedModelRoute",
    "/_localbase/local-sessions": "the operation writes its own line",
    "/_localbase/usage": "the operation writes its own line",
    "/_localbase/update": "the operation writes its own line",
    "/_localbase/runs/{rest...}": "a person's own work",
    "/v1/videos/{job_id}": "a person's own work",
    "/v1/videos/{job_id}/cancel": "a person's own work",
    "/_localbase/tools/ready": "reads only",
    "/_localbase/tools/{id}/refresh": "a person's own tools, unchanged by them",
    "/_localbase/tools/{id}/call": "a person's own call, which nothing records",
    "/_localbase/web-search/query": "a person's own search, which nothing records",
    "/_localbase/web-search/page": "a person's own search, which nothing records",
    "/_localbase/research": "a person's own research, which nothing records",
    "/_localbase/research/{id}": "a person's own research, which nothing records",
    "/_localbase/research/{id}/start": "a person's own research, which nothing records",
    "/_localbase/research/{id}/finish": "a person's own research, which nothing records",
    "/_localbase/research/{id}/stop": "a person's own research, which nothing records",
    "/_localbase/research/{id}/delivered": "a person's own research, which nothing records",
    "/v1/models/{model...}": "reads only",
    "/_localbase/models": "reads only",
    "/v1/videos/{job_id}/content": "reads only",
    "/": "matches nothing"
  }
  const onlyReads = (methods: ReadonlyArray<string>) => methods.every((m) => m === "GET" || m === "HEAD")
  const unaudited = routeSpecs(false).filter(
    (r) =>
      typeof r.access === "object" &&
      r.audit === undefined &&
      r.usage === undefined &&
      !onlyReads(r.methods ?? ["POST"]) &&
      !("checks" in r.access && onlyReads(Object.keys(r.access.checks)))
  )
  expect(unaudited.map((r) => r.pattern).filter((p) => elsewhere[p] === undefined)).toEqual([])
})

/** Sends each step in turn and checks its status and the "event action" lines it wrote, without "audit.". */
type Step = readonly [what: string, send: () => Promise<Answer>, status: number, line: string]
const expectLines = async (g: Gateway, steps: ReadonlyArray<Step>) => {
  for (const [what, send, status, line] of steps) {
    const from = g.audits().length
    const r = await send()
    const lines = g
      .audits()
      .slice(from)
      .map((e) => `${String(e.ann["event"]).slice("audit.".length)} ${String(e.ann["action"] ?? "")}`.trim())
    expect([what, r.status, lines]).toEqual([what, status, line === "" ? [] : [line]])
  }
}

test("each change to the models writes one line, and so does each refusal", async () => {
  const g = await newGateway({ fake: true, whole: true, withLibrary: true })
  const { id, raw } = await g.apiKey(PERMISSIONS)
  const reader = await g.key("models:read")
  const planted = "planted-value-q7"
  const post =
    (path: string, body: object | string, token = raw) =>
    () =>
      g.post(path, body, token)
  const manage = (action: string, modelId = CHAT_MODEL) => post(MODELS, { modelId, action })
  const choose = (backendId: string, model = CHAT_MODEL, token = raw) =>
    post(BACKEND, { action: "set", model, backendId }, token)
  await expectLines(g, [
    ["activating", manage("activate"), 200, "models-changed activate"],
    ["enabling no model", manage("enable", "nope"), 400, "models-refused enable"],
    ["a default", post(DEFAULTS, { models: [CHAT_MODEL] }), 200, "default-models-changed set"],
    ["a wrong default", post(DEFAULTS, { models: ["nope"] }), 400, "default-models-refused set"],
    [
      "placing",
      () => g.send("PUT", MODEL + "/placement", { token: raw, body: { mode: "auto" } }),
      200,
      "placement-changed set"
    ],
    [
      "placing no model",
      () => g.send("PUT", `/_localbase/models/${planted}/placement`, { token: raw, body: { mode: "auto" } }),
      404,
      "placement-refused set"
    ],
    ["unplacing", () => g.send("DELETE", MODEL + "/placement", { token: raw }), 200, "placement-changed clear"],
    ["unloading nothing", post(MODEL + "/unload", ""), 404, "unload-refused unload"],
    ["a chat", post("/v1/chat/completions", chatBody("hi")), 200, ""],
    ["unloading", post(MODEL + "/unload", ""), 200, "unload-changed unload"],
    [
      "no recipe",
      post("/_localbase/model-discovery", { action: "install-recipe", modelId: "nope" }),
      404,
      "discovery-refused install-recipe"
    ],
    ["a backend", choose("llama.cpp-cpu"), 200, "model-backend-changed set"],
    ["its reset", post(BACKEND, { action: "reset", model: CHAT_MODEL }), 200, "model-backend-changed reset"],
    ["no such backend", choose(planted), 400, "model-backend-refused set"],
    ["a backend for no model", choose("llama.cpp-cpu", planted), 404, "model-backend-refused set"],
    ["a backend by a reader", choose("llama.cpp-cpu", CHAT_MODEL, reader), 403, "model-backend-refused"],
    ["every local session", post("/_localbase/local-sessions", { action: "revoke-all" }), 200, "local-sessions-revoked"]
  ])
  expect(g.logs.events("audit.model-backend-changed")[0]?.ann).toMatchObject({
    actor_kind: "api-key",
    actor_id: id,
    target_kind: "model",
    target_id: CHAT_MODEL,
    backend_id: "llama.cpp-cpu"
  })
  expect(g.logs.events("audit.model-backend-refused").at(-1)?.ann).toMatchObject({
    status: 403,
    reason: expect.stringMatching(/./)
  })
  for (const secret of [planted, raw]) expect(g.logged()).not.toContain(secret)
})

test("choosing a backend for an import counts as a choice, and automatic doesn't", async () => {
  const g = await newGateway({ withLibrary: true })
  const token = await g.key("models:manage")
  await Effect.runPromise(g.store.setSetting(LOCAL_PATH_IMPORTS_KEY, "on"))
  const dir = tempDir("lb-audit-")
  const source = join(dir, "weights-q4_k_m.gguf")
  writeMoEGGUF(source, 1 << 20)
  for (const [id, backend] of [
    ["chosen", "llama.cpp-cpu"],
    ["automatic", "auto"]
  ]) {
    const { json } = await g.post(IMPORTS, { action: "start", source, task: "chat", id, backend }, token)
    const running = async () => (await g.send("GET", `${IMPORTS}?id=${json.job}`, { token })).json.state === "running"
    expect(await waitFor(10_000, async () => !(await running()))).toBe(true)
  }
  const chosen = g.logs.events("audit.model-backend-changed").map((e) => [e.ann["action"], e.ann["target_id"]])
  expect(chosen).toEqual([["import", "chosen"]])
  removeDir(dir)
})

describe("keys", () => {
  test("a change names who made it and to which key, a refusal says why, and no secret is logged", async () => {
    const g = await newGateway()
    const narrow = await g.apiKey(["keys:manage", "keys:read"])
    const wide = await g.apiKey(["keys:manage", "access:manage"])
    const small = await g.apiKey(["keys:read"])
    const planted = "lb_plantedSecretValueQ7"
    const post = (body: string | object, token = narrow.raw) => g.post(KEYS, body, token)
    const created = await post({ action: "create", name: "made", scopes: ["keys:read"] })
    const rotated = await post(rotateKey(small.id))
    const made: string = created.json.key.id
    await post(setScopes(small.id, "keys:read"))
    await post(revokeKey(small.id))
    await post(rotateKey(wide.id))
    await post({ action: "create", name: "more", scopes: ["access:manage"] })
    await post({ action: planted })
    await post({ action: "rotate", keyId: planted })
    await post({ action: "create", name: "x", scopes: [] }, await g.key("models:read"))
    await post({ action: "create", name: "x", scopes: [] }, "lb_notarealkeyatall")
    const lines = g.audits().map(({ ann }) => {
      const by = ann["actor_id"] === narrow.id ? "narrow" : "another"
      const outcome = String(ann["event"]).endsWith("changed") ? "changed" : `${ann["status"]} ${ann["reason"]}`
      return [by, ann["action"], ann["target_id"], outcome]
    })
    expect(lines).toEqual([
      ["narrow", "create", made, "changed"],
      ["narrow", "rotate", small.id, "changed"],
      ["narrow", "set-scopes", small.id, "changed"],
      ["narrow", "revoke", small.id, "changed"],
      ["narrow", "rotate", wide.id, "403 exceeds_caller_permissions"],
      ["narrow", "create", "", "403 exceeds_caller_permissions"],
      ["narrow", "", "", "400 validation_failed"],
      ["narrow", "rotate", "", "404 key_not_found"],
      ["another", "", "", "403 insufficient_permissions"]
    ])
    expect(g.audits()[0]?.ann["scopes"]).toBe("keys:read")
    for (const secret of [created.json.secret, rotated.json.secret, narrow.raw, planted, "lb_notarealkeyatall"])
      expect(g.logged()).not.toContain(secret)
  })

  test("a person is named by their session's id, never their email", async () => {
    const g = await newGateway()
    const who = person("browser:person-hash", ["keys:manage", "keys:read"], "person@example.com")
    const wide = await g.apiKey(["access:manage"])
    expect((await g.as(who, "POST", KEYS, JSON.stringify(rotateKey(wide.id)))).status).toBe(403)
    expect((await g.as(who, "POST", KEYS, `{"action":"create","name":"mine","scopes":["keys:read"]}`)).status).toBe(201)
    expect(g.audits().map(({ ann }) => [ann["event"], ann["actor_kind"], ann["actor_id"]])).toEqual([
      ["audit.api-key-refused", "browser-session", who.id],
      ["audit.api-key-changed", "browser-session", who.id]
    ])
    expect(g.logged()).not.toContain("person@example.com")
  })
})

test("access: a real change writes a line, saving what is already so doesn't, and a refusal always does", async () => {
  const g = await newGateway()
  const token = await g.key(...PERMISSIONS)
  const post = (body: string | object) => () => g.post(ACCESS, body, token)
  const provider = (name: string, ...permissions: Array<string>) =>
    post(oidc("a", "https://a.example.test", permissions, name))
  const email = (host: string) => post(emailDelivery(host))
  const owner = bindEmail("admin", "owner@example.test")
  const chat = bindDomain("chat", "example.test")
  const policy = (roles: Array<object>, bindings: Array<object>) => async () => {
    const expectedPolicyRevision = (await access(g)).policyRevision
    return g.post(ACCESS, { ...applyPolicy(roles, bindings), expectedPolicyRevision }, token)
  }
  const clearPolicy = (expectedPolicyRevision: string | null) =>
    post({ action: "clear-policy", expectedPolicyRevision })
  const user = (action: string, roles?: Array<string>) => post({ action, email: "friend@example.test", roles })
  const changed = (action: string) => `access-changed ${action}`
  await expectLines(g, [
    ["off when off", post({ action: "disable" }), 200, ""],
    ["no email delivery when none", post({ action: "disable-email-delivery" }), 200, ""],
    ["no policy when none", clearPolicy(null), 200, ""],
    ["a policy that isn't there", clearPolicy("0".repeat(64)), 409, "access-refused clear-policy"],
    ["a provider", provider("A", "inference:chat", "models:read"), 200, changed("upsert-oidc")],
    ["the same provider", provider("A", "inference:chat", "models:read"), 200, ""],
    ["its permissions in another order", provider("A", "models:read", "inference:chat"), 200, ""],
    ["its new name", provider("Renamed", "inference:chat", "models:read"), 200, changed("upsert-oidc")],
    ["email delivery", email("smtp.example.test"), 200, changed("configure-email-delivery")],
    ["the same delivery", email("smtp.example.test"), 200, ""],
    ["another host", email("mail.example.test"), 200, changed("configure-email-delivery")],
    ["a policy", policy([CHAT_ROLE, ADMIN_ROLE], [owner, chat]), 200, changed("apply-policy")],
    ["the same policy reordered", policy([ADMIN_ROLE, CHAT_ROLE], [chat, owner]), 200, ""],
    ["a binding fewer", policy([CHAT_ROLE, ADMIN_ROLE], [owner]), 200, changed("apply-policy")],
    ["clearing it unread", clearPolicy(null), 409, "access-refused clear-policy"],
    ["an invitation", user("invite-user", ["chat"]), 201, changed("invite-user")],
    ["new roles", user("replace-user-roles", ["chat", "admin"]), 200, changed("replace-user-roles")],
    ["the same roles reordered", user("replace-user-roles", ["admin", "chat"]), 200, ""],
    ["disabling", user("disable-user"), 200, changed("disable-user")],
    ["disabling again", user("disable-user"), 200, ""],
    ["enabling", user("enable-user"), 200, changed("enable-user")],
    ["enabling again", user("enable-user"), 200, ""],
    ["removing", user("remove-user"), 200, changed("remove-user")],
    ["a provider replaced", post(cloudflare("inference:chat")), 200, changed("configure-cloudflare")],
    ["the same again", post(cloudflare("inference:chat")), 200, ""],
    [
      "no such provider",
      post({ action: "remove-registration", registrationId: "nobody" }),
      404,
      "access-refused remove-registration"
    ],
    ["off", post({ action: "disable" }), 200, changed("disable")]
  ])
})

describe("a flood of changes", () => {
  test("is summed up after a burst, by area and by a few actors", () => {
    const l = new ChangeLimiter()
    const now = 1_000_000
    const allowed = Array.from({ length: 50 }, (_, i) =>
      i % 2 === 0 ? l.allow(now, "unload", "key_b") : l.allow(now, "placement", "key_a")
    )
    expect(allowed.filter(Boolean).length).toBe(CHANGE_AUDIT_BURST)
    expect(l.flush(now).count).toBe(0)
    const later = now + CHANGE_AUDIT_EVERY_MS
    expect(l.allow(later, "placement", "key_a")).toBe(true)
    expect(l.flush(later)).toEqual({
      count: 30,
      others: 0,
      areas: "placement=15,unload=15",
      actors: "key_a=15,key_b=15"
    })
    const people = 1000
    l.drain(later)
    for (let i = 0; i < CHANGE_AUDIT_BURST; i++) l.allow(later, "placement", "spent")
    l.drain(later)
    for (let i = 0; i < people; i++) l.allow(later, "placement", `key_${i % (people / 2)}`)
    const got = l.drain(later)
    expect([got.count, got.others]).toEqual([people, people - CHANGE_AUDIT_ACTORS * 2])
    expect(got.actors.split(",").length).toBe(CHANGE_AUDIT_ACTORS)
  })

  test("doesn't hide a change to keys or access", async () => {
    const g = await newGateway()
    const { id, raw } = await g.apiKey(PERMISSIONS)
    for (let i = 0; i < 40; i++) await g.send("PUT", "/_localbase/computer-name", { token: raw, body: { name: "x" } })
    await g.post(KEYS, { action: "create", name: "later", scopes: [] }, raw)
    await g.post(ACCESS, cloudflare("inference:chat"), raw)
    await Effect.runPromise(Effect.provide(g.server.logHeldBack(), g.logs.layer))
    const count = (event: string) => g.logs.events(`audit.${event}`).length
    expect([count("computer-name-changed"), count("api-key-changed"), count("access-changed")]).toEqual([
      CHANGE_AUDIT_BURST,
      1,
      1
    ])
    expect(g.logs.events("audit.changes-summary").map((e) => e.ann)).toMatchObject([
      { areas: "computer-name=20", count: 20, actors: `${id}=20`, other_actors_count: 0 }
    ])
  })
})

describe("a line", () => {
  const withRoute = async (path: string, change: { action: string; targetId: string }, handler = Effect.void) => {
    const g = await newGateway()
    const answered = Effect.as(handler, HttpServerResponse.empty({ status: 200 }))
    g.server.mux.handle(path, auditedRoute(g.server, "voices", () => ({ ...change, targetKind: "voice" }))(answered))
    return { g, token: await g.key(...PERMISSIONS) }
  }

  test.each([
    ["action", { action: 'x\n{"event":"audit.forged"}', targetId: "ok" }, { action: "", target_id: "ok" }],
    ["target", { action: "rename", targetId: 'x\n{"event":"audit.forged"}' }, { action: "rename", target_id: "" }]
  ])("leaves out an %s that isn't the shape of one", async (_what, change, logged) => {
    const { g, token } = await withRoute("/test/odd", change)
    await g.send("PATCH", "/test/odd", { token })
    expect(g.audits().map((e) => e.ann)).toMatchObject([logged])
    expect(auditActorLabel("api-key", "x\ny")).toBe("")
  })

  test("is written even when the client goes away", async () => {
    let done = false
    const slow = Effect.andThen(
      Effect.sleep("200 millis"),
      Effect.sync(() => void (done = true))
    )
    const { g, token } = await withRoute("/test/abandoned", { action: "rename", targetId: "v1" }, slow)
    await g.send("PATCH", "/test/abandoned", { token, signal: AbortSignal.timeout(50) }).catch(() => {})
    expect(await waitFor(2000, () => g.audits().length > 0)).toBe(true)
    expect([done, g.audits()[0]?.ann["target_id"]]).toEqual([true, "v1"])
  })
})
