// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * audit_routes_test.go: every route is classified for the audit log, the change limiter keeps the
 * log small without hiding key and access changes, and an id that isn't the shape of one never
 * reaches the log.
 */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { HttpServerResponse } from "effect/http"
import { PERMISSIONS } from "../../../src/auth/auth.ts"
import {
  auditActorLabel,
  auditedRoute,
  CHANGE_AUDIT_ACTORS,
  CHANGE_AUDIT_BURST,
  CHANGE_AUDIT_EVERY_MS,
  ChangeLimiter
} from "../../../src/gateway/audit.ts"
import { listAPIKeys } from "../../../src/store/keys.ts"
import { type Gateway, newGateway } from "../gatewaytest.ts"
import { gatewayPatterns, isSignInPath } from "./matrix.ts"

const ROUTE_AUDIT_CLASSES: Readonly<Record<string, string>> = {
  "/_localbase/computer-name": "limited",
  "/_localbase/hf-token": "limited",
  "/_localbase/model-backend": "limited",
  "/_localbase/model-management": "limited",
  "/_localbase/default-chat-models": "limited",
  "/_localbase/model-discovery": "limited",
  "/_localbase/model-imports": "limited",
  "/_localbase/voices": "limited",
  "/_localbase/voices/": "limited",
  "/_localbase/models/{model_id...}": "limited: unload and placement; the rest only read",
  "/_localbase/access-management": "unconditional",
  "/_localbase/api-keys": "unconditional",
  "/_localbase/local-sessions": "unconditional",
  "/_localbase/usage": "unconditional",
  "/_localbase/update": "unconditional",
  "/_localbase/runs": "deliberately not: a person's own work, not administration",
  "/_localbase/runs/{rest...}": "deliberately not: a person's own work, not administration",
  "/v1/videos": "deliberately not: a person's own work, not administration",
  "/v1/videos/{job_id}": "deliberately not: a person's own work, not administration",
  "/v1/videos/{job_id}/content": "deliberately not: a person's own work, not administration",
  "/v1/videos/{job_id}/cancel": "deliberately not: a person's own work, not administration",
  "/health": "read",
  "/health/ready": "read",
  "/openapi.json": "read",
  "/_localbase/instance": "read",
  "/_localbase/host": "read",
  "/_localbase/default-model": "read",
  "/_localbase/model-context": "read",
  "/_localbase/placement-state": "read",
  "/_localbase/backends": "read",
  "/_localbase/auth-profiles": "read",
  "/_localbase/models": "read",
  "/v1/models": "read",
  "/v1/models/{model...}": "read",
  "/v1/responses": "inference",
  "/v1/chat/completions": "inference",
  "/v1/embeddings": "inference",
  "/v1/decisions": "inference",
  "/v1/systemone": "inference",
  "/v1/audio/transcriptions": "inference",
  "/v1/audio/translations": "inference",
  "/v1/audio/speech": "inference",
  "/v1/images/generations": "inference",
  "/v1/images/edits": "inference",
  "/app": "pages",
  "/app/": "pages",
  "/{$}": "pages",
  "/": "nothing: unmatched paths"
}

test("every route is classified for audit", () => {
  const seen = new Set(gatewayPatterns())
  for (const p of seen) {
    if (!(p in ROUTE_AUDIT_CLASSES) && !isSignInPath(p)) expect(`${p} is not classified`).toBe("")
  }
  for (const p of Object.keys(ROUTE_AUDIT_CLASSES)) expect(`${p}: ${seen.has(p)}`).toBe(`${p}: true`)
})

test("the change limiter", () => {
  const l = new ChangeLimiter()
  const now = 1_000_000
  let allowed = 0
  for (let i = 0; i < 50; i++) {
    const [area, actor] = i % 2 === 0 ? ["unload", "key_b"] : ["placement", "key_a"]
    if (l.allow(now, area, actor)) allowed++
  }
  expect(allowed).toBe(CHANGE_AUDIT_BURST)
  expect(l.flush(now).count).toBe(0)
  const later = now + CHANGE_AUDIT_EVERY_MS
  expect(l.allow(later, "placement", "key_a")).toBe(true)
  expect(l.flush(later)).toEqual({ count: 30, others: 0, areas: "placement=15,unload=15", actors: "key_a=15,key_b=15" })
  expect(l.flush(later).count).toBe(0)
  for (let i = 0; i < 25; i++) l.allow(later, "voices", "cli")
  expect(l.drain(later)).toEqual({ count: 6, others: 0, areas: "voices=6", actors: "cli=6" })
})

test("the change limiter names a few actors", () => {
  const l = new ChangeLimiter()
  const now = 1_000_000
  for (let i = 0; i < CHANGE_AUDIT_BURST; i++) l.allow(now, "placement", "key_spent")
  const people = 100_000
  for (let i = 0; i < people; i++) l.allow(now, "placement", "key_" + (i % (people / 2)))
  const got = l.drain(now)
  expect(got.count).toBe(people)
  expect(got.others).toBe(people - CHANGE_AUDIT_ACTORS * 2)
  expect(got.actors.split("=").length - 1).toBe(CHANGE_AUDIT_ACTORS)
  expect(got.actors).toContain("key_0=2")
  expect(l.drain(now).count).toBe(0)
  expect(auditActorLabel("api-key", "x\ny")).toBe("")
  expect(auditActorLabel("cli", "")).toBe("cli")
})

const auditEvents = (g: Gateway) =>
  g.logs.records.filter((r) => String(r.ann["event"] ?? "").startsWith("audit.")).map((r) => r.ann)

const send = async (g: Gateway, key: string, method: string, path: string, body: string) => {
  const r = await g.fetch(path, { method, body, token: key, headers: { "Content-Type": "application/json" } })
  return { status: r.status, text: await r.text() }
}

test("a flood does not hide key changes", async () => {
  const g = await newGateway()
  const key = await g.key(...PERMISSIONS)
  const id = (await Effect.runPromise(listAPIKeys(g.store.sql)))[0]?.id ?? ""
  for (let i = 0; i < 100; i++) {
    const r = await send(g, key, "PUT", "/_localbase/computer-name", `{"name":"x"}`)
    expect(r.status).toBe(200)
  }
  const created = await send(
    g,
    key,
    "POST",
    "/_localbase/api-keys",
    `{"action":"create","name":"later","scopes":["keys:read"]}`
  )
  expect([200, 201]).toContain(created.status)
  for (const body of [
    `{"action":"configure-cloudflare","provider":{"kind":"cloudflare-access","teamDomain":"team.cloudflareaccess.com","audience":"aud"},"origin":"https://lb.example.test","permissions":[]}`,
    `{"action":"disable"}`
  ]) {
    const r = await send(g, key, "POST", "/_localbase/access-management", body)
    expect(`${r.status} ${r.text}`).toStartWith("200")
  }
  await Effect.runPromise(Effect.provide(g.server.logHeldBack(), g.logs.layer))
  let changed = 0
  let keys = 0
  let access = 0
  const summaries: Array<Readonly<Record<string, unknown>>> = []
  for (const ev of auditEvents(g)) {
    if (ev["event"] === "audit.computer-name-changed") changed++
    if (ev["event"] === "audit.api-key-changed") keys++
    if (ev["event"] === "audit.access-changed") access++
    if (ev["event"] === "audit.changes-summary") summaries.push(ev)
  }
  expect({ changed, keys, access, summaries: summaries.length }).toEqual({
    changed: CHANGE_AUDIT_BURST,
    keys: 1,
    access: 2,
    summaries: 1
  })
  expect(summaries[0]?.["areas"]).toBe("computer-name=80")
  expect(summaries[0]?.["count"]).toBe(80)
  expect(summaries[0]?.["actors"]).toBe(id + "=80")
  expect(summaries[0]?.["other_actors_count"]).toBe(0)
}, 60_000)

test("a change with an odd target logs no target", async () => {
  const g = await newGateway()
  const odd = 'x\n{"event":"audit.changes-summary"}'
  const h = auditedRoute(g.server, "voices", (r) =>
    r.method === "POST"
      ? { action: odd, targetKind: "voice", targetId: "ok" }
      : { action: "rename", targetKind: "voice", targetId: odd }
  )(Effect.succeed(HttpServerResponse.empty({ status: 200 })))
  g.server.mux.handle("/test/odd", h)
  const key = await g.key(...PERMISSIONS)
  await g.fetch("/test/odd", { method: "PATCH", body: "{}", token: key })
  let events = auditEvents(g)
  expect(events.length).toBe(1)
  expect(events[0]?.["target_id"]).toBe("")
  expect(events[0]?.["action"]).toBe("rename")
  await g.fetch("/test/odd", { method: "POST", body: "{}", token: key })
  events = auditEvents(g)
  expect(events.length).toBe(2)
  expect(events[1]?.["action"]).toBe("")
  expect(events[1]?.["target_id"]).toBe("ok")
})

test("a change whose client goes away still runs to its audit line", async () => {
  // Go never stops a handler (it only cancels the request's context), so audited always writes its
  // line after next returns. Here the client goes before the handler is done.
  const g = await newGateway()
  let done = false
  const h = auditedRoute(g.server, "voices", () => ({ action: "rename", targetKind: "voice", targetId: "v1" }))(
    Effect.sleep("300 millis").pipe(
      Effect.andThen(Effect.sync(() => (done = true))),
      Effect.as(HttpServerResponse.empty({ status: 200 }))
    )
  )
  g.server.mux.handle("/test/abandoned", h)
  const key = await g.key(...PERMISSIONS)
  const ac = new AbortController()
  setTimeout(() => ac.abort(), 50)
  await g.fetch("/test/abandoned", { method: "PATCH", body: "{}", token: key, signal: ac.signal }).catch(() => {})
  await Bun.sleep(600)
  expect(done).toBe(true)
  const events = auditEvents(g).filter((e) => e["event"] === "audit.voices-changed")
  expect(events.length).toBe(1)
  expect(events[0]?.["target_id"]).toBe("v1")
})
