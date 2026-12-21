// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/gateway/runs/harness_test.go and gatewaytest/runs.go: a Manager whose inner requests go to
 * stubInner, not to a gateway, served over a real socket for one caller, "local", and a client that
 * talks to it as the pages do.
 */
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Exit, Logger, Queue, References, Scope, Stream, Tracer } from "effect"
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http"
import { pathOf } from "../../../src/gateway/browser/paths.ts"
import { CurrentRunHooks } from "../../../src/gateway/httpx/hooks.ts"
import * as Hooks from "../../../src/gateway/httpx/hooks.ts"
import { type InnerHandler, make, type Manager, type Options } from "../../../src/gateway/runs/manager.ts"
import { marshalSorted } from "../../../src/obs/json.ts"

/** gatewaytest.ChatModel: the chat model of the test catalog. */
export const CHAT_MODEL = "qwen3.5-9b-q4_k_m"

/** The request id the stub's chat answers carry, as the gateway's middleware sets one. */
export const REQUEST_ID = "lbreq_stub"

export interface StubOptions {
  /** FAKE_DELAY_MS: the backend keeps quiet this long before it answers. */
  readonly delayMs?: number
  /** FAKE_CANCEL_LOG: called when a stream is told to stop before it ends. */
  readonly onCancel?: () => void
  /** Told of each chat request the stub is given: its body, its Host and its URL. */
  readonly onChat?: (seen: { readonly body: string; readonly host: string; readonly url: string }) => void
}

const enc = new TextEncoder()

const words = (n: string): Array<string> => {
  const k = Number.parseInt(n, 10) || 0
  return Array.from({ length: k }, (_, i) => `w${i + 1} `)
}

const jsonAnswer = (status: number, text: string) =>
  HttpServerResponse.text(text, { status, contentType: "application/json" })

/**
 * asGateway: what the gateway's request middleware does around a route: a server span carrying the
 * request id (set before the route runs, as Go's middleware sets the header first), and the id on the
 * answer's X-Localbase-Request-Id.
 */
const asGateway = (route: InnerHandler): InnerHandler =>
  Effect.gen(function* () {
    yield* Effect.annotateCurrentSpan({ "localbase.request_id": REQUEST_ID })
    const response = yield* route
    return HttpServerResponse.setHeader(response, "x-localbase-request-id", REQUEST_ID)
  }).pipe(Effect.withSpan("POST /v1", { kind: "server" }))

/**
 * stubInner: answers a run's inner request the way the gateway's /v1 routes do, for what the runs tests
 * send:
 *   - a chat: the last message's content says what comes back. "fake:slow <n>" streams n words 50 ms
 *     apart, "fake:burst <n>" streams n words at once, "fake:reply <text>" streams the text,
 *     "fake:context" is refused with 400 and the backend's context error, "fake:streamerr <payload>"
 *     starts the stream and then sends the payload as an event; anything else streams "ok". A model
 *     other than CHAT_MODEL is refused with 404 before the queue.
 *   - an image: a JSON result, as the image route answers.
 * Like the real routes, it tells the run when its request is queued and admitted, once the body is
 * accepted, and how the answer ended.
 */
export const stubInner = (o: StubOptions = {}): InnerHandler =>
  asGateway(
    Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest
      const path = pathOf(req.url)
      if (req.method === "POST" && path === "/v1/images/generations") {
        const prompt = yield* Effect.orElseSucceed(req.text, () => "")
        yield* Hooks.queue
        yield* Hooks.admit
        // "fake:slow-image" in the prompt keeps the backend busy for a second first.
        if (prompt.includes("fake:slow-image")) {
          yield* Effect.sleep(1000).pipe(Effect.onInterrupt(() => Effect.sync(() => o.onCancel?.())))
        }
        return jsonAnswer(200, `{"created":1,"data":[{"b64_json":"iVBORw0KGgo="}]}`)
      }
      if (req.method !== "POST" || path !== "/v1/chat/completions") return HttpServerResponse.empty({ status: 404 })
      const text = yield* Effect.orElseSucceed(req.text, () => "")
      o.onChat?.({ body: text, host: req.headers["host"] ?? "", url: req.url })
      let parsed: { model?: unknown; messages?: Array<{ content?: unknown }> } | undefined
      try {
        parsed = JSON.parse(text) as typeof parsed // the test's own requests
      } catch {
        parsed = undefined
      }
      const messages = Array.isArray(parsed?.messages) ? parsed.messages : []
      if (parsed === undefined || messages.length === 0) {
        return jsonAnswer(
          400,
          `{"error":{"type":"invalid_request_error","code":"invalid_value","message":"Invalid input"}}`
        )
      }
      if (parsed.model !== CHAT_MODEL) {
        return jsonAnswer(
          404,
          `{"error":{"type":"invalid_request_error","code":"model_not_found","message":"The model does not exist."}}`
        )
      }
      yield* Hooks.queue
      yield* Hooks.admit
      const hooks = yield* CurrentRunHooks
      const last = messages[messages.length - 1]?.content
      const mode = typeof last === "string" ? last : ""
      if (mode === "fake:context") {
        hooks?.finished?.("")
        return jsonAnswer(
          400,
          `{"error":{"type":"invalid_request_error","code":"context_length_exceeded","message":"The request exceeds the context size."}}`
        )
      }
      let list = ["ok"]
      let pause = 0
      if (mode.startsWith("fake:slow ")) {
        list = words(mode.slice("fake:slow ".length))
        pause = 50
      } else if (mode.startsWith("fake:burst ")) list = words(mode.slice("fake:burst ".length))
      else if (mode.startsWith("fake:reply ")) list = [mode.slice("fake:reply ".length)]
      const chunk = (delta: Record<string, unknown>, finish: string | null) =>
        enc.encode(
          "data: " +
            marshalSorted({
              id: "chatcmpl-stub",
              object: "chat.completion.chunk",
              model: CHAT_MODEL,
              choices: [{ index: 0, delta, finish_reason: finish }]
            }) +
            "\n\n"
        )
      const stream = Stream.callback<Uint8Array>((queue) =>
        Effect.gen(function* () {
          if (o.delayMs !== undefined && o.delayMs > 0) yield* Effect.sleep(o.delayMs)
          yield* Queue.offer(queue, chunk({ role: "assistant" }, null))
          if (mode.startsWith("fake:streamerr ")) {
            yield* Queue.offer(queue, enc.encode(`data: ${mode.slice("fake:streamerr ".length)}\n\n`))
            hooks?.finished?.("")
            yield* Queue.end(queue)
            return
          }
          if (mode === "fake:emergency") {
            // A memory emergency stops the backend mid-stream: the relay ends and says so.
            for (const word of words("3")) yield* Queue.offer(queue, chunk({ content: word }, null))
            hooks?.finished?.("memory_emergency")
            yield* Queue.end(queue)
            return
          }
          for (const word of list) {
            if (pause > 0) yield* Effect.sleep(pause)
            yield* Queue.offer(queue, chunk({ content: word }, null))
          }
          yield* Queue.offer(queue, chunk({}, "stop"))
          yield* Queue.offer(queue, enc.encode("data: [DONE]\n\n"))
          hooks?.finished?.("finish_reason")
          yield* Queue.end(queue)
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              hooks?.finished?.("request_aborted")
              o.onCancel?.()
            })
          )
        )
      )
      return HttpServerResponse.stream(stream, {
        status: 200,
        contentType: "text/event-stream"
      })
    })
  )

/** A log line the manager wrote: its message, level and annotations. */
export interface LogLine {
  readonly message: string
  readonly level: string
  readonly annotations: Record<string, unknown>
}

export const tempDir = (): string => mkdtempSync(join(tmpdir(), "lb-runs-"))

/** stubOptions: a Manager's options with stubInner behind it, for one caller, "local", keeping its runs in dir. */
export const stubOptions = (dir: string, stub: StubOptions = {}): Options => ({
  handler: stubInner(stub),
  owner: Effect.succeed("local"),
  dir
})

export interface Made {
  readonly mgr: Manager
  readonly logs: Array<LogLine>
  readonly close: () => Promise<void>
}

/** NewManager: a manager open until close, with its log lines kept. */
export const newManager = (options: Options): Made => {
  const logs: Array<LogLine> = []
  const logger = Logger.make(({ message, logLevel, fiber }) => {
    const text = Array.isArray(message) ? message.map(String).join(" ") : String(message)
    logs.push({ message: text, level: logLevel, annotations: { ...fiber.getRef(References.CurrentLogAnnotations) } })
  })
  const scope = Scope.makeUnsafe()
  const mgr = Effect.runSync(make(options).pipe(Scope.provide(scope), Effect.provide(Logger.layer([logger]))))
  return { mgr, logs, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) }
}

export interface Harness extends Made {
  readonly base: string
  readonly client: RunClient
}

const open: Array<() => Promise<void>> = []

/** Closes every harness the tests opened. */
export const closeAll = async (): Promise<void> => {
  for (const close of open.splice(0)) await close()
}

/** newRunHarness: serves a Manager's routes, as the gateway does for one caller, "local". */
export const newRunHarness = (
  stub: StubOptions = {},
  options: Partial<Options> = {},
  dir: string = join(tempDir(), "runs"),
  tracer?: Tracer.Tracer
): Harness => {
  const made = newManager({ ...stubOptions(dir, stub), ...options })
  const { mgr } = made
  const app = Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const p = pathOf(req.url)
    if (p === "/_localbase/runs") return yield* mgr.list
    if (p.startsWith("/_localbase/runs/")) return yield* mgr.route
    return HttpServerResponse.empty({ status: 404 })
  })
  const handler = HttpEffect.toWebHandler(
    tracer === undefined ? app : Effect.provideService(app, Tracer.Tracer, tracer)
  )
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => handler(r), idleTimeout: 0 })
  const base = `http://127.0.0.1:${server.port}`
  const close = async () => {
    await made.close()
    await server.stop(true)
  }
  open.push(close)
  return { ...made, close, base, client: new RunClient(base) }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** WaitFor: polls cond for up to ms. */
export const waitFor = async (ms: number, cond: () => boolean | Promise<boolean>): Promise<boolean> => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await cond()) return true
    await sleep(20)
  }
  return cond()
}

/** ChatBody: a chat request for CHAT_MODEL with one user message, content. */
export const chatBody = (content: string): string =>
  `{"model":"${CHAT_MODEL}","messages":[{"role":"user","content":"${content}"}]}`

/** Words: what the stub streams for "fake:slow n" and "fake:burst n". */
export const wordsOf = (n: number): string => words(String(n)).join("")

export type Json = Record<string, unknown>

/** Content: the text of a run's output. */
export const content = (m: Json): string => {
  const out = m["output"]
  if (typeof out !== "object" || out === null) return ""
  const s = (out as Json)["content"]
  return typeof s === "string" ? s : ""
}

export interface RunEventSeen {
  readonly id: number
  readonly name: string
  readonly data: string
}

const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"])

/** RunClient: talks to one gateway as one caller. */
export class RunClient {
  constructor(readonly base: string) {}

  async do(method: string, path: string, body = "", headers: Record<string, string> = {}): Promise<[number, Json]> {
    const r = await fetch(this.base + path, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(method === "GET" || method === "HEAD" ? {} : { body })
    })
    const text = await r.text()
    let m: Json = {}
    try {
      const v: unknown = JSON.parse(text)
      if (typeof v === "object" && v !== null) m = v as Json // a JSON object
    } catch {
      // not JSON: an empty answer
    }
    return [r.status, m]
  }

  /** Start: creates a chat run and returns its id. */
  async start(text: string): Promise<string> {
    const [code, m] = await this.do("POST", "/_localbase/runs/v1/chat/completions", chatBody(text))
    if (code !== 202 || m["object"] !== "localbase.run") throw new Error(`create: ${code} ${JSON.stringify(m)}`)
    return String(m["id"])
  }

  async get(id: string): Promise<Json> {
    const [code, m] = await this.do("GET", "/_localbase/runs/" + id)
    if (code !== 200) throw new Error(`get ${id}: ${code} ${JSON.stringify(m)}`)
    return m
  }

  /** WaitStatus: polls until the run reaches one of the statuses; a run that ended otherwise fails. */
  async waitStatus(id: string, ...statuses: Array<string>): Promise<Json> {
    let m: Json = {}
    const ok = await waitFor(10_000, async () => {
      m = await this.get(id)
      return statuses.includes(String(m["status"])) || TERMINAL.has(String(m["status"]))
    })
    if (!ok || !statuses.includes(String(m["status"]))) {
      throw new Error(`run ${id}: status ${String(m["status"])}, want ${statuses.join("|")}: ${JSON.stringify(m)}`)
    }
    return m
  }

  /**
   * Events: reads a run's event stream until stop returns true or the stream ends; the events, the
   * comments seen, and the response headers.
   */
  async events(
    id: string,
    headers: Record<string, string> = {},
    query = "",
    stop?: (events: Array<RunEventSeen> | undefined) => boolean
  ): Promise<{ events: Array<RunEventSeen>; comments: number; headers: Headers }> {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 15_000)
    const r = await fetch(this.base + "/_localbase/runs/" + id + "/events" + query, { headers, signal: ac.signal })
    if (r.status !== 200 || r.body === null) throw new Error(`events ${id}: ${r.status}`)
    const events: Array<RunEventSeen> = []
    let comments = 0
    let cur = { id: 0, name: "", data: "" }
    let buf = ""
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += value
        for (;;) {
          const nl = buf.indexOf("\n")
          if (nl < 0) break
          const line = buf.slice(0, nl)
          buf = buf.slice(nl + 1)
          if (line === "") {
            if (cur.name !== "") {
              events.push(cur)
              if (stop?.(events)) return { events, comments, headers: r.headers }
            }
            cur = { id: 0, name: "", data: "" }
          } else if (line.startsWith(":")) {
            comments++
            if (stop?.(undefined)) return { events, comments, headers: r.headers }
          } else if (line.startsWith("id: ")) cur.id = Number.parseInt(line.slice(4), 10)
          else if (line.startsWith("event: ")) cur.name = line.slice(7)
          else if (line.startsWith("data: ")) cur.data = line.slice(6)
        }
      }
    } catch {
      // the timeout
    } finally {
      clearTimeout(timer)
      ac.abort()
    }
    return { events, comments, headers: r.headers }
  }
}

/** streamErr: the chat content that makes the stub send payload as a stream event (its quotes escaped for the JSON). */
export const streamErr = (payload: string): string => "fake:streamerr " + payload.replaceAll('"', '\\"')

/** flushed: once the checkpoints mgr was asked for are on disk (they are written on another thread). */
export const flushed = (mgr: Manager): Promise<void> => Effect.runPromise(mgr.store.flush)
