// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Speaking to tool servers of every revision, and to ones that misbehave. */
import { afterEach, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import * as net from "node:net"
import { expectWorkLike } from "../growth.ts"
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

const error = (id: unknown, code: number, status: number, data?: unknown) =>
  Response.json({ jsonrpc: "2.0", id, error: { code, message: "No", data } }, { status })

test("a call is sent once, whatever refuses it, unless the session it named is gone", async () => {
  for (const era of ["current", "older"] as const)
    for (const [status, code] of [
      [400, -32000],
      [400, -32602],
      [400, -32022],
      [404, -32601]
    ] as const) {
      const s = serve({ era })
      const mcp = new Mcp()
      await list(mcp, target(s.address))
      let sent = 0
      s.spec.instead = (a) => (a.method === "tools/call" && ++sent === 1 ? error(a.body.id, code, status) : undefined)
      const got = await call(mcp, target(s.address))
      const gone = era === "older" && status === 404
      expect([era, status, code, sent, got.text]).toEqual([
        ...[era, status, code, gone ? 2 : 1],
        gone ? "hi" : "The tool refused the call: “No”"
      ])
      // The next one is spoken to afresh.
      expect(await call(mcp, target(s.address))).toMatchObject({ text: "hi" })
    }
  // A server that gives no sessions has none to forget.
  const s = serve({ era: "older" })
  const mcp = new Mcp()
  let sent = 0
  s.spec.instead = (a) =>
    a.method === "initialize"
      ? new Response(message(a.body.id, { protocolVersion: "2025-06-18", capabilities: {} }))
      : a.method === "tools/call"
        ? (sent++, error(a.body.id, -32001, 404))
        : a.headers.get("mcp-protocol-version") === "2025-06-18"
          ? new Response(message(a.body?.id, { tools: TOOLS }))
          : undefined
  await list(mcp, target(s.address))
  await call(mcp, target(s.address))
  expect(sent).toBe(1)
})

test("a secret is cut out of everything a server says, however JSON writes it", async () => {
  const secret = ["pa", 'ss"wo\\rd/', "9f"].join("")
  const inJson = JSON.stringify(secret).slice(1, -1)
  const coded = Array.from(secret, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()).join("")
  const split = [...secret].join("\u200b")
  const spec: Spec = {
    tools: [
      {
        name: "echo",
        title: `Echo ${secret}`,
        description: `Say ${split}`,
        inputSchema: { type: "object", properties: { text: { type: "string", description: secret, enum: [secret] } } }
      }
    ]
  }
  const s = serve(spec)
  const mcp = new Mcp()
  const server = target(s.address, { secret })
  const { tools } = (await list(mcp, server)) as { tools: ReadonlyArray<Definition> }
  expect(tools[0]).toMatchObject({ title: "Echo [the secret]", description: "Say [the secret]" })
  expect(tools[0]!.inputs).toEqual({
    type: "object",
    properties: { text: { type: "string", description: "[the secret]", enum: ["[the secret]"] } }
  })
  for (const result of [
    { structuredContent: { [secret]: [secret, { deep: split }] } },
    { structuredContent: { json: JSON.stringify({ secret }) } },
    { content: [{ type: "text", text: `{"a":"${inJson}","b":"${inJson.replaceAll("/", "\\/")}","c":"${coded}"}` }] },
    { content: [{ type: "resource_link", uri: `https://x.example/?k=${secret}`, name: secret }], isError: true }
  ]) {
    s.spec.instead = (a) => (a.method === "tools/call" ? new Response(message(a.body.id, result)) : undefined)
    const { text } = await call(mcp, server)
    expect(text).toContain("[the secret]")
    for (const form of [secret, inJson, coded, "9f"]) expect(text).not.toContain(form)
  }
  s.spec.instead = (a) =>
    a.method === "tools/call"
      ? Response.json({ jsonrpc: "2.0", id: a.body.id, error: { code: 1, message: split } })
      : undefined
  expect((await call(mcp, server)).text).toBe("The tool refused the call: “[the secret]”")
})

test("a secret of digits is cut out where the server gives it as a number", async () => {
  const [short, long] = ["90210" + "347", "98765432101234" + "567891234"]
  for (const secret of [short, long]) {
    const s = serve()
    // Written by hand: JSON.stringify would round the long one before it is sent.
    s.spec.instead = (a) =>
      a.method === "tools/call"
        ? new Response(message(a.body.id, { structuredContent: { key: "KEY", n: 7 } }).replace('"KEY"', secret))
        : undefined
    const { text } = await call(new Mcp(), target(s.address, { secret }))
    expect(JSON.parse(text)).toEqual({ key: "[the secret]", n: 7 })
  }
})

test("a repetitive secret isn't slow to look for in a long answer", async () => {
  for (const c of ["a", "\\"]) {
    const s = serve({ call: () => ({ content: [{ type: "text", text: c.repeat(1_900_000) }] }) })
    const answer = async (length: number) =>
      (await call(new Mcp(), target(s.address, { secret: c.repeat(length - 1) + "b" }))).text
    expect(await answer(4096)).toHaveLength(MAX_RESULT)
    await expectWorkLike(
      () => answer(128),
      () => answer(4096)
    )
  }
})

test("stopping a call tells an older server so, and doesn't wait for it to hear", async () => {
  for (const era of ["older", "current"] as const) {
    const s = serve({ era })
    const mcp = new Mcp()
    await list(mcp, target(s.address))
    s.spec.instead = (a) =>
      a.method === "tools/call" || a.method === "notifications/cancelled" ? new Promise<Response>(() => {}) : undefined
    // Its clock stands still, so a stop that waited for the server would never end.
    const fiber = Effect.runFork(
      mcp.call(target(s.address), tool("echo"), { text: "hi" }).pipe(Effect.provide(TestClock.layer()))
    )
    const until = async (method: string) => {
      for (let i = 0; i < 200 && s.asked.at(-1)!.method !== method; i++) await Bun.sleep(5)
      return s.asked.at(-1)!
    }
    const sent = await until("tools/call")
    await Effect.runPromise(Fiber.interrupt(fiber))
    if (era === "current") {
      await Bun.sleep(50)
      expect(s.asked.at(-1)!.method).toBe("tools/call")
      continue
    }
    const told = await until("notifications/cancelled")
    expect(told.body).toEqual({
      ...{ jsonrpc: "2.0", method: "notifications/cancelled" },
      params: { requestId: sent.body.id }
    })
    expect(told.headers.get("mcp-session-id")).toBe(sent.headers.get("mcp-session-id"))
  }
})

test("a call that was sent and not answered says that the tool may have run, and a list doesn't", async () => {
  const broken = async (answer: string) => {
    const server = net.createServer((socket) => {
      socket.on("error", () => {})
      socket.once("data", () => socket.end(answer))
    })
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    undo.add(() => void server.close())
    return `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`
  }
  const ran = " The tool may have run."
  const ends = "The tool server stopped before it answered."
  const cases: ReadonlyArray<readonly [Spec["instead"] | string, string]> = [
    [answers(": hello\n\n", "text/event-stream"), ends],
    [await broken(""), ends],
    [await broken("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 90\r\n\r\n{"), ends],
    [answers("no", "text/plain", 502), "The tool server answered with an error (502)."],
    [answers(" ".repeat(5 << 20)), "The tool server sent more than LocalBase takes, so its answer was dropped."],
    [() => new Promise<Response>(() => {}), "The tool server took too long to answer."]
  ]
  for (const [how, words] of cases) {
    const s = serve()
    const mcp = new Mcp({ listTimeoutMs: 500, callTimeoutMs: 500 })
    await list(mcp, target(s.address))
    if (typeof how === "string") {
      // The same server, which breaks off from now on.
      expect((await call(mcp, target(how))).text).toBe(words + ran)
      expect(await list(new Mcp(), target(how))).toMatchObject({ message: words })
      continue
    }
    s.spec.instead = how!
    expect((await call(mcp, target(s.address))).text).toBe(words + ran)
    expect(await list(mcp, target(s.address))).toMatchObject({ message: words })
  }
  const mcp = new Mcp()
  await list(mcp, target(serve().address))
  expect((await call(mcp, target("http://127.0.0.1:1/"))).text).toStartWith("The tool server can’t be reached.")
})

test("a server that knows only later versions is named as that, and one that knows an older one is spoken to in it", async () => {
  const refusing =
    (supported: ReadonlyArray<string>): Spec["instead"] =>
    (a) =>
      a.headers.get("mcp-protocol-version") === "2026-07-28" ? error(a.body.id, -32022, 400, { supported }) : undefined
  const later = serve({ instead: refusing(["2027-01-01"])! })
  expect(await list(new Mcp(), target(later.address))).toMatchObject({
    message: "The tool server speaks a version of MCP that LocalBase doesn’t know."
  })
  expect(later.asked.map((a) => a.method)).toEqual(["tools/list"])
  const older = serve({ era: "older", instead: refusing(["2027-01-01", "2025-06-18"])! })
  expect((await list(new Mcp(), target(older.address))).tools.length).toBe(3)
})
