// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * anonymous_log_test.go: requests with no credential are counted rather than logged past a burst,
 * what was held back is summarised with the totals, and someone with a key is always on record.
 */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { HttpServerResponse } from "effect/http"
import { Sampler } from "../../../src/obs/sampler.ts"
import { type Gateway, newGateway, type Options } from "../gatewaytest.ts"

const gateway = async (everyMs: number, burst: number, o: Options = {}) => {
  const g = await newGateway(o)
  g.server.anonLog = new Sampler(everyMs, burst)
  const key = await g.key("models:read")
  return { g, key }
}

const getWith = async (g: Gateway, path: string, credential = "") => {
  const r = await g.fetch(path, credential === "" ? {} : { token: credential })
  await r.arrayBuffer()
  return r.status
}

const postKeys = async (g: Gateway, credential = "") => {
  const r = await g.fetch("/_localbase/api-keys", {
    method: "POST",
    body: `{"action":"create","name":"x","scopes":["models:read"]}`,
    ...(credential === "" ? {} : { token: credential })
  })
  await r.arrayBuffer()
  return r.status
}

/** The request lines with no accepted credential, and the summaries. */
const anonymousEvents = (g: Gateway) => {
  let lines = 0
  const summaries: Array<{ level: string; ann: Readonly<Record<string, unknown>> }> = []
  for (const r of g.logs.records) {
    if (r.ann["event"] === "http.anonymous-summary") summaries.push({ level: r.level, ann: r.ann })
    if (r.ann["event"] === "http.request" && r.ann["auth_outcome"] !== "authenticated") lines++
  }
  return { lines, summaries }
}
const heldBack = (s: ReturnType<typeof anonymousEvents>["summaries"]) =>
  s.reduce((n, x) => n + Number(x.ann["count"] ?? 0), 0)
const requestLines = (g: Gateway) => g.logs.events("http.request").length

test("requests with no credential are counted, not logged", async () => {
  const { g, key } = await gateway(3_600_000, 5)
  for (let i = 0; i < 300; i++) expect(await getWith(g, "/v1/models")).toBe(401)
  expect(requestLines(g)).toBe(5)
  for (let i = 0; i < 50; i++) await getWith(g, "/v1/models", "lb_notarealkeyatall")
  expect(requestLines(g)).toBe(5)
  for (let i = 0; i < 50; i++) expect(await getWith(g, "/v1/models", key)).toBe(200)
  expect(requestLines(g)).toBe(55)
  expect(JSON.stringify(g.logs.records.map((r) => r.ann))).not.toContain("lb_notarealkeyatall")
}, 60_000)

test("what was held back is summarised", async () => {
  const { g } = await gateway(200, 5)
  for (let i = 0; i < 50; i++) await getWith(g, "/v1/models")
  await Bun.sleep(250)
  await getWith(g, "/health") // anything arriving later brings it out, even a probe
  const { lines, summaries } = anonymousEvents(g)
  expect(summaries.length).toBeGreaterThan(0)
  expect(lines + heldBack(summaries)).toBe(50)
})

test("shutdown says what was held back", async () => {
  const { g, key } = await gateway(3_600_000, 5)
  for (let i = 0; i < 300; i++) await getWith(g, "/v1/models")
  for (let i = 0; i < 7; i++) await postKeys(g)
  const admin = await g.key("access:manage")
  expect(key).not.toBe("")
  await postKeys(g, admin) // someone with a key isn't in these counts: they're audited
  expect(anonymousEvents(g).summaries).toEqual([])
  await Effect.runPromise(Effect.provide(g.server.logHeldBack(), g.logs.layer))
  let { lines, summaries } = anonymousEvents(g)
  expect(summaries.length).toBe(1)
  expect(lines).toBe(5)
  expect(summaries[0]?.ann["count"]).toBe(302)
  expect(summaries[0]?.ann["refused_total"]).toBe(307)
  expect(summaries[0]?.ann["admin_refused_total"]).toBe(7)
  expect(summaries[0]?.level).toBe("Warn")
  // Writing it again adds nothing to what was held back, and the totals stand.
  await Effect.runPromise(Effect.provide(g.server.logHeldBack(), g.logs.layer))
  ;({ summaries } = anonymousEvents(g))
  expect(summaries.length).toBe(2)
  expect(summaries[1]?.ann["count"]).toBe(0)
  expect(summaries[1]?.ann["refused_total"]).toBe(307)
  expect(summaries[1]?.level).toBe("Info")
}, 60_000)

test("summaries carry the totals", async () => {
  const { g } = await gateway(200, 1)
  for (let i = 0; i < 10; i++) await getWith(g, "/v1/models")
  await postKeys(g)
  await Bun.sleep(250)
  await getWith(g, "/health")
  const { summaries } = anonymousEvents(g)
  const last = summaries[summaries.length - 1]
  expect(last?.ann["refused_total"]).toBe(11)
  expect(last?.ann["admin_refused_total"]).toBe(1)
})

test("only refusals are in the totals", async () => {
  const { g } = await gateway(3_600_000, 5)
  g.server.mux.handle("/test-only-missing", Effect.succeed(HttpServerResponse.empty({ status: 404 })))
  g.server.mux.handle("/test-only-forbidden", Effect.succeed(HttpServerResponse.empty({ status: 403 })))
  for (let i = 0; i < 20; i++) expect(await getWith(g, "/test-only-missing")).toBe(404)
  for (let i = 0; i < 3; i++) expect(await getWith(g, "/test-only-forbidden")).toBe(403)
  await Effect.runPromise(Effect.provide(g.server.logHeldBack(), g.logs.layer))
  const { summaries } = anonymousEvents(g)
  expect(summaries.length).toBe(1)
  expect(summaries[0]?.ann["count"]).toBe(18)
  expect(summaries[0]?.ann["refused_total"]).toBe(3)
})

test("a quiet gateway says nothing when it stops", async () => {
  const { g, key } = await gateway(3_600_000, 5)
  for (let i = 0; i < 20; i++) {
    await getWith(g, "/health")
    await getWith(g, "/v1/models", key)
  }
  await Effect.runPromise(Effect.provide(g.server.logHeldBack(), g.logs.layer))
  expect(anonymousEvents(g).summaries).toEqual([])
})

test("no-auth has no summary, and is not sampled", async () => {
  const { g } = await gateway(3_600_000, 5, { noAuth: true })
  for (let i = 0; i < 40; i++) {
    await getWith(g, "/v1/models")
    await postKeys(g)
  }
  await Effect.runPromise(Effect.provide(g.server.logHeldBack(), g.logs.layer))
  expect(anonymousEvents(g).summaries).toEqual([])
  expect(g.logs.events("http.request").filter((r) => r.ann["http.path"] === "/v1/models").length).toBe(40)
}, 60_000)

test("server errors are always logged", async () => {
  const { g } = await gateway(3_600_000, 1)
  g.server.mux.handle("/test-only-broken", Effect.succeed(HttpServerResponse.empty({ status: 500 })))
  for (let i = 0; i < 10; i++) expect(await getWith(g, "/test-only-broken")).toBe(500)
  expect(g.logs.events("http.request").filter((r) => r.ann["http.status"] === 500).length).toBe(10)
})
