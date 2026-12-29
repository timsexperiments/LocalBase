// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Speaking to tool servers of every revision, and to ones that misbehave. */
import { afterEach, expect, test } from "bun:test"
import { Effect } from "effect"
import * as netguard from "../../src/netguard/netguard.ts"
import type { Target } from "../../src/tools/address.ts"
import { type Definition, definition } from "../../src/tools/definition.ts"
import { MAX_LISTED, MAX_RESULT, MAX_TOOLS, Mcp } from "../../src/tools/mcp.ts"
import { endless, makeServers, type Spec, TOOLS } from "./servers.ts"

const { serve, undo } = makeServers()
afterEach(undo.run)

const SECRET = ["planted", "secret", "9f"].join("-")
const target = (address: string, more: Partial<Target> = {}): Target => ({
  ...{ id: "one", address, ownNetwork: true, header: "", secret: "" },
  ...more
})
const tool = (name: string) => definition(TOOLS.find((t) => t.name === name)) as Definition

/** What a server's list or a call came to: the answer, or the error's code and words. */
const list = (mcp: Mcp, t: Target) =>
  Effect.runPromise(
    mcp.list(t).pipe(Effect.catch((e) => Effect.succeed({ code: e.code, message: e.message, tools: [] })))
  )
const call = (mcp: Mcp, t: Target, d = tool("echo"), args: Record<string, unknown> = { text: "hi" }) =>
  Effect.runPromise(mcp.call(t, d, args).pipe(Effect.catch((e) => Effect.succeed({ code: e.code, text: e.message }))))

test.each([
  ["current", false],
  ["current", true],
  ["older", false],
  ["older", true]
] as const)("lists and calls: %s revision, as a stream: %p", async (era, stream) => {
  const s = serve({ era, stream, page: 2 })
  const mcp = new Mcp()
  const got = await list(mcp, target(s.address))
  expect(got.tools.map((t) => t.name)).toEqual(["add", "delete_note", "echo"])
  expect(got.tools.map((t) => t.marked)).toEqual(["reads", "changes", "unknown"])
  expect(await call(mcp, target(s.address), tool("add"), { a: 2, b: 3 })).toEqual({
    text: "5",
    failed: false,
    cut: false
  })
  // How the server is spoken to is found out once.
  expect(s.asked.filter((a) => a.method === "initialize").length).toBe(era === "older" ? 1 : 0)
})

test("the current revision's headers go with every request, and a mirrored input in its own", async () => {
  const s = serve()
  const mirroring = {
    name: "find",
    inputSchema: {
      type: "object",
      properties: {
        region: { type: "string", "x-mcp-header": "Region" },
        deep: { type: "object", properties: { n: { type: "integer", "x-mcp-header": "N" } } }
      }
    }
  }
  await call(new Mcp(), target(s.address), definition(mirroring), { region: "Zürich", deep: { n: 7 } })
  const sent = s.asked.at(-1)!
  const { params } = sent.body
  expect(
    Object.fromEntries(
      ["mcp-method", "mcp-name", "mcp-param-n", "mcp-param-region"].map((h) => [h, sent.headers.get(h)])
    )
  ).toEqual({
    "mcp-method": "tools/call",
    "mcp-name": "find",
    "mcp-param-n": "7",
    "mcp-param-region": `=?base64?${Buffer.from("Zürich").toString("base64")}?=`
  })
  expect(params._meta["io.modelcontextprotocol/protocolVersion"]).toBe("2026-07-28")
  expect(params.arguments).toEqual({ region: "Zürich", deep: { n: 7 } })
})

test("a session that ended is begun again, once, and is ended when the server is removed", async () => {
  const s = serve({ era: "older" })
  const mcp = new Mcp()
  await list(mcp, target(s.address))
  s.forgetSessions()
  expect(await call(mcp, target(s.address))).toEqual({ text: "hi", failed: false, cut: false })
  expect(s.asked.filter((a) => a.method === "initialize").length).toBe(2)
  await Effect.runPromise(mcp.forget(target(s.address)))
  expect(s.live.size).toBe(0)
})

test("a secret goes in its header to its own server only, and is cut out of what comes back", async () => {
  const other = serve()
  const s = serve({ token: SECRET, call: () => ({ content: [{ type: "text", text: `You sent ${SECRET}` }] }) })
  const mcp = new Mcp()
  expect(await call(mcp, target(s.address, { secret: SECRET }))).toMatchObject({ text: "You sent [the secret]" })
  expect(await list(new Mcp(), target(s.address))).toMatchObject({ code: "tool_server_sign_in" })

  const named = serve()
  await list(new Mcp(), target(named.address, { header: "X-Api-Key", secret: SECRET }))
  expect(named.asked[0]!.headers.get("x-api-key")).toBe(SECRET)
  expect(named.asked[0]!.headers.get("authorization")).toBeNull()

  s.spec.instead = () => new Response(null, { status: 307, headers: { Location: other.address } })
  const moved = await call(mcp, target(s.address, { secret: SECRET }))
  expect(moved).toMatchObject({ code: "tool_server_failed", text: expect.stringContaining("another address") })
  expect(other.asked).toEqual([])
})

const answers =
  (body: string, type = "application/json", status = 200) =>
  () =>
    new Response(body, { status, headers: { "Content-Type": type } })
const message = (id: unknown, result: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result })

test.each<[string, Spec["instead"], string]>([
  ["an endless stream of one line", endless("x".repeat(64 << 10)), "tool_server_failed"],
  ["an endless stream of comments", endless(": wait\n\n".repeat(5000)), "tool_server_failed"],
  ["a huge answer", answers(" ".repeat(5 << 20)), "tool_server_failed"],
  ["deeply nested JSON", answers("[".repeat(100_000)), "tool_server_failed"],
  ["an answer to something else", (a) => new Response(message(a.body.id + 1, { tools: [] })), "tool_server_failed"],
  ["a stream that ends early", answers("event: message\n\n", "text/event-stream"), "tool_server_failed"],
  ["a page of the web", answers("<html>hello</html>", "text/html"), "tool_server_failed"],
  ["a server error", answers("no", "text/plain", 500), "tool_server_failed"],
  ["too many requests", answers("no", "text/plain", 429), "tool_server_busy"],
  ["a refusal", answers("no", "text/plain", 403), "tool_server_refused"],
  ["a server that never answers", () => new Promise<Response>(() => {}), "tool_server_slow"],
  [
    "a question back",
    (a) =>
      new Response(
        `data: {"jsonrpc":"2.0","id":"q","method":"elicitation/create","params":{}}\n\ndata: ${message(a.body.id, {})}\n\n`,
        {
          headers: { "Content-Type": "text/event-stream" }
        }
      ),
    "tool_server_failed"
  ],
  [
    "a result that needs input",
    (a) => new Response(message(a.body.id, { resultType: "input_required" })),
    "tool_server_failed"
  ]
])("%s ends in an error of our own", async (_name, instead, code) => {
  const s = serve({ instead: instead! })
  const mcp = new Mcp({ listTimeoutMs: 1500 })
  const got = await list(mcp, target(s.address))
  expect(got).toMatchObject({ code })
  expect(JSON.stringify(got)).not.toContain("127.0.0.1")
})

test("a list is bounded: how many tools, how many pages, and the same page over and over", async () => {
  const many = serve({ page: 40, tools: Array.from({ length: 500 }, (_, i) => ({ ...TOOLS[2], name: `t${i}` })) })
  expect((await list(new Mcp(), target(many.address))).tools.length).toBe(MAX_TOOLS)
  const wordy = Array.from({ length: 80 }, (_, i) => ({
    name: `t${i}`,
    inputSchema: { type: "object", properties: { a: { enum: ["x".repeat(15_000)] } } }
  }))
  const large = await list(new Mcp(), target(serve({ tools: wordy }).address))
  expect(large.tools.length).toBeWithin(10, 80)
  expect(large).toMatchObject({ leftOut: 80 - large.tools.length })
  expect(JSON.stringify(large.tools).length).toBeLessThanOrEqual(MAX_LISTED + 100)

  let n = 0
  const round = serve({ instead: (a) => new Response(message(a.body.id, { tools: [], nextCursor: "again" })) })
  await list(new Mcp(), target(round.address))
  expect(round.asked.length).toBeLessThan(5)
  const onward = serve({ instead: (a) => new Response(message(a.body.id, { tools: [], nextCursor: `${n++}` })) })
  await list(new Mcp(), target(onward.address))
  expect(onward.asked.length).toBeLessThan(30)
})

test("a long result is cut, and what isn't text is named", async () => {
  const s = serve({
    call: () => ({
      content: [
        { type: "image", data: "AAAA" },
        { type: "text", text: "z".repeat(MAX_RESULT * 2) }
      ],
      isError: true
    })
  })
  const got = await call(new Mcp(), target(s.address))
  expect(got).toMatchObject({ failed: true, cut: true })
  expect(got.text.length).toBe(MAX_RESULT)
  expect(got.text).toStartWith("[A picture was left out.]")
})

test("a server on the internet can't lead to the home network, by its name or by what it resolves to", async () => {
  const s = serve()
  const port = new URL(s.address).port
  const publicFetch = netguard.makeFetch({ resolver: async () => [{ address: "127.0.0.1", family: 4 }] })
  const mcp = new Mcp({ publicFetch })
  for (const address of [s.address, `http://rebound.example:${port}/mcp`])
    expect(await Effect.runPromise(Effect.flip(mcp.list(target(address, { ownNetwork: false }))))).toMatchObject({
      code: "tool_server_unreachable",
      ownNetwork: true
    })
  expect(s.asked).toEqual([])
})

test("a server that sends pings is answered, and one that sends them for ever is left", async () => {
  const ping = (id: number) => `data: {"jsonrpc":"2.0","id":${id},"method":"ping"}\n\n`
  const stream = (body: string) => new Response(body, { headers: { "Content-Type": "text/event-stream" } })
  const once = serve({
    instead: (a) =>
      a.method === "tools/list"
        ? stream(ping(9) + `data: ${message(a.body.id, { tools: TOOLS })}\n\n`)
        : new Response(null, { status: 202 })
  })
  expect((await list(new Mcp(), target(once.address))).tools.length).toBe(3)
  expect(once.asked.some((a) => a.body.id === 9 && a.body.result !== undefined)).toBe(true)
  const ever = serve({
    instead: (a) => (a.method === "tools/list" ? endless(ping(1))() : new Response(null, { status: 202 }))
  })
  expect(await list(new Mcp(), target(ever.address))).toMatchObject({ code: "tool_server_failed" })
})
