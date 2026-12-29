// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A small client of the Model Context Protocol over Streamable HTTP: lists a server's tools and calls one.
 * It speaks the revision without sessions first, and the ones that begin with `initialize` to a server that
 * knows only those. Nothing a server answers is trusted: how much, how long and how many are bounded, a
 * redirect isn't followed, and what a server asks of its client is refused.
 */
import { Effect } from "effect"
import * as netguard from "../netguard/netguard.ts"
import { isObject } from "../shared/guards.ts"
import { parse } from "../shared/json.ts"
import { Version } from "../version/version.ts"
import { drop, type Fetch, firstBytes, NoAnswer, send } from "../websearch/request.ts"
import { plainLine, start, visible } from "../websearch/text.ts"
import type { Target } from "./address.ts"
import { type Definition, definition, mirrored } from "./definition.ts"
import { ToolError, toolError } from "./errors.ts"

const CURRENT = "2026-07-28"
/** The revisions that begin with `initialize`, the one asked for first. */
const OLDER: ReadonlyArray<string> = ["2025-11-25", "2025-06-18", "2025-03-26"]
const CLIENT = { name: "LocalBase", version: Version }

export const MAX_TOOLS = 100
/** Characters of all a server’s tools together, which are kept in the database. */
export const MAX_LISTED = 512 << 10
const MAX_PAGES = 20
const MAX_ANSWER = 4 << 20
const MAX_DEPTH = 100
/** The longest result a chat is given, in characters. */
export const MAX_RESULT = 60_000
const LIST_TIMEOUT_MS = 20_000
const CALL_TIMEOUT_MS = 120_000
/** How many servers' sessions are remembered. */
const MAX_CONNECTIONS = 200

/** How a server is spoken to. */
type Connection =
  { readonly era: "current" } | { readonly era: "older"; readonly version: string; readonly session?: string }

interface RpcError {
  readonly code: number
  readonly message: string
  readonly data: unknown
}
interface Reply {
  readonly status: number
  /** One of these, unless what came back isn't an answer. */
  readonly result?: Record<string, unknown>
  readonly error?: RpcError
}

interface Sent {
  readonly method: string
  readonly params?: Record<string, unknown>
  /** What the current revision repeats in headers. */
  readonly headers?: Readonly<Record<string, string>>
}

export interface Listed {
  readonly tools: ReadonlyArray<Definition>
  /** How many the server offers that LocalBase can't use or keep. */
  readonly leftOut: number
}

export interface Answer {
  readonly text: string
  /** The server says the call failed. */
  readonly failed: boolean
  readonly cut: boolean
}

const failed = (message: string) => toolError("tool_server_failed", message)
const notMcp = () =>
  failed(
    "What answers at that address isn’t a tool server LocalBase can use. It has to speak MCP over Streamable HTTP; the address often ends in /mcp."
  )
const unreachable = "The tool server can’t be reached. Check its address and that it is running."
const tooMuch = (more = "") =>
  failed("The tool server sent more than LocalBase takes, so its answer was dropped." + more)
const stopped = (more: string) => failed("The tool server stopped before it answered." + more)
const unknownVersion = () => failed("The tool server speaks a version of MCP that LocalBase doesn’t know.")
/** Added when a call was sent and no answer to it came: it may have done something. */
const doubt = (method: string) => (method === "tools/call" ? " The tool may have run." : "")
/** The connection was made and then broke, so what was sent may have been read. */
const brokeOff = (cause: unknown) =>
  isObject(cause) && /^(?:ECONNRESET|ECONNABORTED|EPIPE|ConnectionClosed)$/.test(String(cause["code"]))
const asks = () =>
  failed("The tool asked for more than its inputs, such as a question to you. LocalBase can’t answer that.")

/** A value as a header carries it: as it is, or encoded when it couldn't be read back. */
const headerValue = (value: string): string =>
  /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(value) && !/^=\?base64\?.*\?=$/i.test(value)
    ? value
    : `=?base64?${Buffer.from(value).toString("base64")}?=`

const at = (value: unknown, path: ReadonlyArray<string>): unknown =>
  path.reduce<unknown>((v, name) => (isObject(v) && Object.hasOwn(v, name) ? v[name] : undefined), value)

const rpcError = (v: Record<string, unknown>): RpcError | undefined => {
  const e = v["error"]
  if (!isObject(e) || typeof e["code"] !== "number") return undefined
  return { code: e["code"], message: typeof e["message"] === "string" ? e["message"] : "", data: e["data"] }
}

/** What a message is to a request: its answer, a question of the server's own, or nothing to it. */
const readMessage = (
  v: unknown,
  id: number
): Omit<Reply, "status"> | { readonly asked: string; readonly id: unknown } | undefined => {
  if (!isObject(v)) return undefined
  if (typeof v["method"] === "string") return v["id"] === undefined ? undefined : { asked: v["method"], id: v["id"] }
  if (v["id"] !== id) return undefined
  const error = rpcError(v)
  if (error !== undefined) return { error }
  return isObject(v["result"]) ? { result: v["result"] } : undefined
}

const parsed = (text: string | Uint8Array): unknown => {
  const r = parse(text, MAX_DEPTH)
  return r._tag === "Success" ? r.success : undefined
}

/** The data of an event stream's events, one at a time, of at most limit bytes in all. */
const events = <A, E>(
  res: Response,
  limit: number,
  over: () => ToolError,
  each: (data: string) => Effect.Effect<A | undefined, E>
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => res.body?.getReader()),
    (reader) =>
      Effect.gen(function* () {
        const decoder = new TextDecoder()
        let size = 0
        let line = ""
        let data: Array<string> = []
        while (reader !== undefined) {
          const { done, value } = yield* Effect.tryPromise({
            try: () => reader.read(),
            catch: (cause) => new NoAnswer({ cause })
          })
          if (done) return undefined
          size += value.byteLength
          if (size > limit) return yield* over()
          const [first = "", ...more] = decoder.decode(value, { stream: true }).split("\n")
          line += first
          for (const next of more) {
            const whole = line.endsWith("\r") ? line.slice(0, -1) : line
            line = next
            if (whole.startsWith("data:")) data.push(whole.slice(whole[5] === " " ? 6 : 5))
            else if (whole === "" && data.length > 0) {
              const answer = yield* each(data.join("\n"))
              if (answer !== undefined) return answer
              data = []
            }
          }
        }
        return undefined
      }),
    (reader) => Effect.promise(async () => void reader?.cancel().catch(() => {}))
  )

export interface Options {
  /** For a server on the internet, and one on the person's own network. */
  readonly publicFetch?: Fetch
  readonly ownFetch?: Fetch
  readonly listTimeoutMs?: number
  readonly callTimeoutMs?: number
}

export class Mcp {
  private readonly connections = new Map<string, Connection>()
  private readonly publicFetch: Fetch
  private readonly ownFetch: Fetch
  private last = 0

  constructor(private readonly o: Options = {}) {
    this.publicFetch = o.publicFetch ?? netguard.makeFetch({})
    this.ownFetch = o.ownFetch ?? netguard.makeFetch({ allowPrivate: true })
  }

  /** The tools a server offers now. */
  list(server: Target): Effect.Effect<Listed, ToolError> {
    return this.bounded(server, this.o.listTimeoutMs ?? LIST_TIMEOUT_MS, "tools/list", this.listed(server))
  }

  call(server: Target, tool: Definition, args: Record<string, unknown>): Effect.Effect<Answer, ToolError> {
    return this.bounded(server, this.o.callTimeoutMs ?? CALL_TIMEOUT_MS, "tools/call", this.called(server, tool, args))
  }

  /** Forgets how a server is spoken to, and lets it forget the session. */
  forget(server: Target): Effect.Effect<void> {
    return this.ended(server).pipe(Effect.timeout(5000), Effect.ignore)
  }

  private readonly ended = Effect.fnUntraced({ self: this }, function* (server: Target) {
    const c = this.connections.get(server.id)
    this.connections.delete(server.id)
    if (c?.era !== "older" || c.session === undefined) return
    const res = yield* send(
      this.fetchFor(server),
      new URL(server.address),
      { method: "DELETE", headers: this.headers(server, c) },
      CLIENT.name
    )
    yield* drop(res)
  })

  private fetchFor(server: Target): Fetch {
    return server.ownNetwork ? this.ownFetch : this.publicFetch
  }

  private bounded<A>(server: Target, ms: number, method: string, work: Effect.Effect<A, ToolError | NoAnswer>) {
    return work.pipe(
      Effect.catchTag("NoAnswer", (e) =>
        Effect.fail(
          new ToolError({
            code: "tool_server_unreachable",
            message: unreachable,
            ownNetwork: !server.ownNetwork && netguard.isBlocked(e.cause)
          })
        )
      ),
      Effect.timeoutOrElse({
        duration: ms,
        orElse: () =>
          Effect.fail(toolError("tool_server_slow", "The tool server took too long to answer." + doubt(method)))
      })
    )
  }

  private headers(server: Target, c: Connection | undefined): Record<string, string> {
    return {
      ...(server.secret === ""
        ? {}
        : server.header === ""
          ? { Authorization: `Bearer ${server.secret}` }
          : { [server.header]: server.secret }),
      ...(c === undefined ? {} : { "MCP-Protocol-Version": c.era === "current" ? CURRENT : c.version }),
      ...(c?.era === "older" && c.session !== undefined ? { "Mcp-Session-Id": c.session } : {})
    }
  }

  private post(server: Target, c: Connection | undefined, message: object, headers: Readonly<Record<string, string>>) {
    return send(
      this.fetchFor(server),
      new URL(server.address),
      {
        method: "POST",
        headers: {
          ...headers,
          ...this.headers(server, c),
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ jsonrpc: "2.0", ...message })
      },
      CLIENT.name
    )
  }

  /** Sends one request and reads its answer; a status says there was none the protocol knows. */
  private ask(server: Target, c: Connection | undefined, sent: Sent) {
    return Effect.suspend(() => {
      const id = ++this.last
      return this.asked(server, c, sent, id).pipe(
        // The current revision ends a request with its connection. The older ones want to be told, which nobody waits for.
        Effect.onInterrupt(() =>
          c?.era === "older"
            ? this.post(server, c, { method: "notifications/cancelled", params: { requestId: id } }, {}).pipe(
                Effect.flatMap(drop),
                Effect.timeout(5000),
                Effect.ignore,
                Effect.forkDetach
              )
            : Effect.void
        )
      )
    })
  }

  private readonly asked = Effect.fnUntraced(
    { self: this },
    function* (server: Target, c: Connection | undefined, { method, params = {}, headers = {} }: Sent, id: number) {
      const unanswered = () => stopped(doubt(method))
      const current = c?.era === "current"
      const meta = {
        "io.modelcontextprotocol/protocolVersion": CURRENT,
        "io.modelcontextprotocol/clientInfo": CLIENT,
        "io.modelcontextprotocol/clientCapabilities": {}
      }
      const res = yield* this.post(
        server,
        c,
        { id, method, params: current ? { ...params, _meta: meta } : params },
        current ? { ...headers, "Mcp-Method": method } : {}
      ).pipe(Effect.catchTag("NoAnswer", (e) => Effect.fail(brokeOff(e.cause) ? unanswered() : e)))
      const refused = refusal(res, server.secret !== "", doubt(method))
      if (refused !== undefined) {
        yield* drop(res)
        return yield* refused
      }
      const session = res.headers.get("mcp-session-id") ?? undefined
      const type = (res.headers.get("content-type") ?? "").toLowerCase()
      if (res.status === 200 && type.startsWith("text/event-stream")) {
        let pings = 0
        const reply = yield* events(
          res,
          MAX_ANSWER,
          () => tooMuch(doubt(method)),
          Effect.fnUntraced({ self: this }, function* (data: string) {
            const value = parsed(data)
            for (const v of Array.isArray(value) ? value : [value]) {
              const m = readMessage(v, id)
              if (m === undefined) continue
              if (!("asked" in m)) return m
              if (m.asked !== "ping") return yield* asks()
              if (++pings > 20) return yield* tooMuch(doubt(method))
              yield* Effect.flatMap(this.post(server, c, { id: m.id, result: {} }, {}), drop)
            }
            return undefined
          })
        ).pipe(Effect.catchTag("NoAnswer", unanswered))
        if (reply === undefined) return yield* unanswered()
        return { reply: { ...reply, status: 200 } as Reply, session }
      }
      const { bytes, cut } = yield* firstBytes(res, MAX_ANSWER).pipe(Effect.catchTag("NoAnswer", unanswered))
      if (cut) return yield* tooMuch(doubt(method))
      const value = parsed(bytes)
      for (const v of Array.isArray(value) ? value : [value]) {
        const m = readMessage(v, id)
        if (m !== undefined && !("asked" in m)) return { reply: { ...m, status: res.status } as Reply, session }
        // A request that couldn't be read is refused under no id.
        const error = isObject(v) && res.status !== 200 && (v["id"] ?? null) === null ? rpcError(v) : undefined
        if (error !== undefined) return { reply: { error, status: res.status }, session }
      }
      return { reply: { status: res.status } as Reply, session }
    }
  )

  /** Begins as the older revisions do. */
  private readonly initialize = Effect.fnUntraced({ self: this }, function* (server: Target) {
    const { reply, session } = yield* this.ask(server, undefined, {
      method: "initialize",
      params: { protocolVersion: OLDER[0], capabilities: {}, clientInfo: CLIENT }
    })
    if (reply.result === undefined) return yield* notMcp()
    const version = reply.result["protocolVersion"]
    if (typeof version !== "string") return yield* notMcp()
    if (!OLDER.includes(version)) return yield* unknownVersion()
    if (session !== undefined && !/^[\x21-\x7e]{1,1024}$/.test(session)) return yield* notMcp()
    const c: Connection = { era: "older", version, ...(session === undefined ? {} : { session }) }
    const res = yield* this.post(server, c, { method: "notifications/initialized" }, {})
    yield* drop(res)
    const refused = refusal(res, server.secret !== "")
    if (refused !== undefined) return yield* refused
    this.remember(server, c)
    return c
  })

  private remember(server: Target, c: Connection) {
    this.connections.delete(server.id)
    this.connections.set(server.id, c)
    for (const id of this.connections.keys()) {
      if (this.connections.size <= MAX_CONNECTIONS) break
      this.connections.delete(id)
    }
  }

  /** How a server is spoken to, found out by asking for its tools as the current revision does. */
  private readonly connect = Effect.fnUntraced({ self: this }, function* (server: Target) {
    const known = this.connections.get(server.id)
    if (known !== undefined) return known
    const c: Connection = { era: "current" }
    const { reply } = yield* this.ask(server, c, { method: "tools/list" })
    // Only a server of the current revision or a later one answers, or refuses with one of these.
    const code = reply.error?.code
    const { supported } = isObject(reply.error?.data) ? reply.error.data : {}
    if (code === -32022 && !(Array.isArray(supported) && supported.some((v) => OLDER.includes(v))))
      return yield* unknownVersion()
    if (reply.result === undefined && code !== -32020 && code !== -32021) return yield* this.initialize(server)
    this.remember(server, c)
    return c
  })

  /** Asks on the server's connection, beginning again once if it no longer knows the session. */
  private readonly request = Effect.fnUntraced({ self: this }, function* (server: Target, sent: Sent) {
    const known = this.connections.has(server.id)
    const c = yield* this.connect(server)
    const first = (yield* this.ask(server, c, sent)).reply
    // It may have forgotten the session, or speak another revision since. What it is asked next begins again.
    const lost = known && first.result === undefined && (first.status === 404 || first.status === 400)
    if (lost && this.connections.get(server.id) === c) this.connections.delete(server.id)
    // Asking for the tools twice does no harm. A call could run twice, unless the session it named was gone: that
    // is all a 404 to it can mean. With a 400 there is no telling.
    const harmless =
      sent.method !== "tools/call" || (first.status === 404 && c.era === "older" && c.session !== undefined)
    const reply = lost && harmless ? (yield* this.ask(server, yield* this.connect(server), sent)).reply : first
    if (reply.result === undefined && reply.error === undefined)
      return yield* reply.status === 200
        ? failed("The tool server’s answer isn’t one to what LocalBase asked." + doubt(sent.method))
        : failed(`The tool server answered with an error (${reply.status}).`)
    if ((reply.result?.["resultType"] ?? "complete") !== "complete") return yield* asks()
    return reply
  })

  private readonly listed = Effect.fnUntraced({ self: this }, function* (server: Target) {
    const tools = new Map<string, Definition>()
    const without = withoutSecret(server.secret)
    const asked = new Set<string>()
    let leftOut = 0
    let size = 0
    let cursor: string | undefined
    for (let page = 0; page < MAX_PAGES; page++) {
      const reply = yield* this.request(server, {
        method: "tools/list",
        ...(cursor === undefined ? {} : { params: { cursor } })
      })
      if (reply.result === undefined)
        return yield* failed(
          `The tool server couldn’t list its tools. It says: ${said(reply.error?.message, server.secret)}`
        )
      const { tools: given, nextCursor } = reply.result
      if (!Array.isArray(given)) return yield* notMcp()
      for (const v of given) {
        const d = definition(scrubbed(v, without))
        // Of two by one name, a call could only mean one.
        const more = d === undefined ? 0 : JSON.stringify(d).length
        if (d === undefined || tools.has(d.name) || tools.size >= MAX_TOOLS || size + more > MAX_LISTED) {
          leftOut++
          continue
        }
        size += more
        tools.set(d.name, d)
      }
      // A server that hands out the same place again would go round for ever.
      if (typeof nextCursor !== "string" || asked.has(nextCursor) || tools.size >= MAX_TOOLS) break
      asked.add(nextCursor)
      cursor = nextCursor
    }
    return { tools: [...tools.values()], leftOut }
  })

  private readonly called = Effect.fnUntraced(
    { self: this },
    function* (server: Target, tool: Definition, args: Record<string, unknown>) {
      const headers: Record<string, string> = { "Mcp-Name": headerValue(tool.name) }
      for (const { header, path } of mirrored(tool.inputs) ?? []) {
        const value = at(args, path)
        if (typeof value === "string" || typeof value === "boolean" || Number.isSafeInteger(value))
          headers[`Mcp-Param-${header}`] = headerValue(String(value))
      }
      const reply = yield* this.request(server, {
        method: "tools/call",
        params: { name: tool.name, arguments: args },
        headers
      })
      if (reply.result === undefined)
        return {
          text: `The tool refused the call: ${said(reply.error?.message, server.secret)}`,
          failed: true,
          cut: false
        } satisfies Answer
      const text = visible(resultText(scrubbed(reply.result, withoutSecret(server.secret)) as Record<string, unknown>))
      return {
        text: start(text, MAX_RESULT),
        failed: reply.result["isError"] === true,
        cut: text.length > MAX_RESULT
      } satisfies Answer
    }
  )
}

/** Takes a secret out of text, as it is or as JSON writes it. */
const withoutSecret = (secret: string): ((text: string) => string) => {
  if (secret.length < 6) return (text) => text
  // No two ways to write a character begin alike, so however many there are, each place is looked at once.
  const letters = Array.from(secret, (c) => {
    const code = c.charCodeAt(0).toString(16).padStart(4, "0")
    const coded = code.replace(/[a-f]/g, (h) => `[${h}${h.toUpperCase()}]`)
    const plain = `\\u${code}`
    const written = c === "/" ? `\\\\?${plain}` : c === '"' || c === "\\" ? `\\\\${plain}` : plain
    return `(?:${written}|\\\\u${coded})`
  })
  const inJson = new RegExp(letters.join(""), "g")
  return (text) => text.replaceAll(secret, "[the secret]").replace(inJson, "[the secret]")
}

/**
 * What a server says, without the secret it was sent: it is shown, kept and handed on. Text that has it
 * loses what can't be seen too, which could stand between its letters.
 */
const scrubbed = (v: unknown, without: (text: string) => string): unknown => {
  if (typeof v === "string") {
    const seen = visible(v)
    const clean = without(seen)
    return clean === seen ? v : clean
  }
  if (Array.isArray(v)) return v.map((x) => scrubbed(x, without))
  if (!isObject(v)) return v
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [scrubbed(k, without), scrubbed(x, without)]))
}

const said = (message = "", secret: string): string =>
  `“${plainLine(withoutSecret(secret)(visible(message)), 300) || "nothing"}”`

/** Why a server turned a request away, whatever was asked. */
const refusal = (res: Response, hasSecret: boolean, more = ""): ToolError | undefined => {
  const { status } = res
  if (status === 401)
    return toolError(
      "tool_server_sign_in",
      hasSecret
        ? "The tool server didn’t accept the secret (401). Check it, and which header it goes in."
        : "The tool server wants a sign-in. LocalBase can send a bearer token or a secret header, but can’t sign in with OAuth."
    )
  if (status === 403) return toolError("tool_server_refused", "The tool server refused (403).")
  if (status === 429)
    return toolError("tool_server_busy", "The tool server says there were too many requests. Try again in a while.")
  if (status >= 300 && status < 400)
    return failed("The tool server sends requests on to another address. Give the address it ends up at.")
  if (status >= 500) return failed(`The tool server answered with an error (${status}).${more}`)
  return undefined
}

const LEFT_OUT: Readonly<Record<string, string>> = { image: "A picture", audio: "A sound" }

/** What a result says, in words. */
const resultText = (result: Record<string, unknown>): string => {
  const content = Array.isArray(result["content"]) ? result["content"] : []
  const string = (v: unknown) => (typeof v === "string" ? v : "")
  const parts = content.flatMap((block: unknown): Array<string> => {
    if (!isObject(block)) return []
    const type = string(block["type"])
    if (type === "text") return [string(block["text"])]
    if (type === "resource_link")
      return [[string(block["title"]) || string(block["name"]), string(block["uri"])].filter(Boolean).join(": ")]
    if (type === "resource" && isObject(block["resource"]) && typeof block["resource"]["text"] === "string")
      return [block["resource"]["text"]]
    return [`[${(Object.hasOwn(LEFT_OUT, type) && LEFT_OUT[type]) || "Something that isn’t text"} was left out.]`]
  })
  if (parts.length === 0 && result["structuredContent"] !== undefined)
    return JSON.stringify(result["structuredContent"], null, 1)
  return parts.join("\n\n")
}
