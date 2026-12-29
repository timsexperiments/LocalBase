// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Tool servers on loopback that speak the protocol, and ones that misuse it. */
import { cleanupStack } from "../fixture.ts"

export interface Asked {
  readonly method: string
  readonly headers: Headers
  readonly body: any
}

type Rpc = { result: unknown } | { error: { code: number; message: string; data?: unknown } }

export const TOOLS = [
  {
    name: "add",
    title: "Add numbers",
    description: "Adds two numbers.",
    inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
    annotations: { readOnlyHint: true }
  },
  {
    name: "delete_note",
    description: "Deletes a note.",
    inputSchema: { type: "object", properties: { id: { type: "string" } } },
    annotations: { destructiveHint: true }
  },
  {
    name: "echo",
    description: "Says it back.",
    inputSchema: { type: "object", properties: { text: { type: "string" } } }
  }
]

export interface Spec {
  /** "current" knows only the revision without sessions; "older" only the ones that begin with initialize. */
  readonly era?: "current" | "older"
  tools?: ReadonlyArray<unknown>
  readonly page?: number
  readonly stream?: boolean
  /** What must be in the Authorization header. */
  readonly token?: string
  readonly call?: (name: string, args: any) => unknown
  /** Answers instead of the server; undefined leaves it to the server. */
  instead?: ((a: Asked, r: Request) => Response | undefined | Promise<Response | undefined>) | undefined
}

export const makeServers = () => {
  const undo = cleanupStack()
  const serve = (spec: Spec = {}) => {
    const era = spec.era ?? "current"
    const asked: Array<Asked> = []
    let sessions = 0
    const live = new Set<string>()
    const rpc = (method: string, params: any): Rpc => {
      const tools = spec.tools ?? TOOLS
      if (method === "tools/list") {
        const from = Number(params?.cursor ?? 0)
        const size = spec.page ?? 1000
        const next = from + size
        return {
          result: { tools: tools.slice(from, next), ...(next < tools.length ? { nextCursor: String(next) } : {}) }
        }
      }
      if (method === "tools/call") {
        if (spec.call !== undefined) return { result: spec.call(params.name, params.arguments) }
        const { a, b, text } = params.arguments
        const said = params.name === "add" ? String(a + b) : params.name === "echo" ? String(text) : "Deleted."
        return { result: { content: [{ type: "text", text: said }] } }
      }
      return { error: { code: -32601, message: "Method not found" } }
    }
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      fetch: async (r) => {
        const text = await r.text()
        const body = text === "" ? undefined : JSON.parse(text)
        const a: Asked = { method: body?.method ?? r.method, headers: r.headers, body }
        asked.push(a)
        const other = await spec.instead?.(a, r)
        if (other !== undefined) return other
        if (spec.token !== undefined && r.headers.get("authorization") !== `Bearer ${spec.token}`)
          return new Response("no", { status: 401, headers: { "WWW-Authenticate": "Bearer" } })
        const answer = (v: Rpc, headers: Record<string, string> = {}) => {
          const message = JSON.stringify({ jsonrpc: "2.0", id: body.id, ...v })
          return spec.stream === true
            ? new Response(`: hello\n\nevent: message\ndata: ${message}\n\n`, {
                headers: { ...headers, "Content-Type": "text/event-stream" }
              })
            : new Response(message, { headers: { ...headers, "Content-Type": "application/json" } })
        }
        const refuse = (status: number, code: number, message: string, data?: unknown) =>
          Response.json({ jsonrpc: "2.0", id: null, error: { code, message, data } }, { status })
        if (era === "current") {
          if (r.headers.get("mcp-protocol-version") !== "2026-07-28" || r.headers.get("mcp-method") !== body.method)
            return refuse(400, -32020, "Header mismatch")
          const reply = rpc(body.method, body.params)
          return "error" in reply ? refuse(404, reply.error.code, reply.error.message) : answer(reply)
        }
        const session = r.headers.get("mcp-session-id") ?? ""
        if (r.method === "DELETE") {
          live.delete(session)
          return new Response(null, { status: 204 })
        }
        if (body.method === "initialize") {
          const id = `session-${++sessions}`
          live.add(id)
          return answer(
            { result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "x", version: "1" } } },
            { "Mcp-Session-Id": id }
          )
        }
        if (!live.has(session))
          return session === ""
            ? refuse(400, -32000, "Bad Request: No valid session ID provided")
            : refuse(404, -32001, "Session not found")
        if (r.headers.get("mcp-protocol-version") !== "2025-06-18") return refuse(400, -32000, "Unsupported version")
        if (body.id === undefined) return new Response(null, { status: 202 })
        return answer(rpc(body.method, body.params))
      }
    })
    undo.add(() => server.stop(true))
    return { address: `http://127.0.0.1:${server.port}/mcp`, asked, spec, forgetSessions: () => live.clear(), live }
  }
  return { serve, undo }
}

/** An event stream that never ends. */
export const endless = (chunk: string) => () =>
  new Response(
    new ReadableStream({
      pull: (c) => {
        c.enqueue(new TextEncoder().encode(chunk))
      }
    }),
    { headers: { "Content-Type": "text/event-stream" } }
  )
