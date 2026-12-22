// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The gateway on a TCP listener (gatewayrun's http.Server): node:http behind a node:net listener the
 * connection caps count, so each request knows its peer and the address it arrived on, its answer
 * has real backpressure and write deadlines, and a client that leaves is noticed.
 */
import { Data, Deferred, Effect, Option } from "effect"
import { HttpServerRequest } from "effect/http"
import * as http from "node:http"
import * as net from "node:net"
import { Readable } from "node:stream"
import type * as Scope from "effect/Scope"
import { type ConnLimits, limitConnections } from "../netlimit/netlimit.ts"
import { nodeConn } from "./conn.ts"
import { BodyGuard, discardUnread } from "./httpx/limits.ts"
import { INNER_ORIGIN, newExchange, type Server } from "./server.ts"
import { joinHostPort } from "../shared/address.ts"

export class ListenError extends Data.TaggedError("ListenError")<{
  readonly address: string
  readonly cause: unknown
}> {
  override get message(): string {
    const why = this.cause instanceof Error ? this.cause.message : String(this.cause)
    return `listen tcp ${this.address}: ${why}`
  }
}

export interface Listening {
  /** The address the listener holds, "host:port". */
  readonly address: string
  readonly port: number
  /** What the listener holds, as node reports it. */
  readonly bound: { readonly address: string; readonly port: number }
  /** Stops accepting, lets requests in flight finish for up to ms, then breaks what is left. */
  readonly shutdown: (ms: number) => Effect.Effect<void>
  /**
   * Waits until the listener fails for good after it started listening (Go: Serve returns an error
   * other than ErrServerClosed), and gives that error. An accept error Go retries (a temporary one,
   * such as too many open files) is not a failure: node goes on accepting.
   */
  readonly failed: Effect.Effect<unknown>
}

/** The accept errors Go's Serve retries (syscall.Errno.Temporary): node goes on listening after them. */
const TEMPORARY_ACCEPT_ERRORS: ReadonlySet<string> = new Set([
  "EINTR",
  "EMFILE",
  "ENFILE",
  "ECONNRESET",
  "ECONNABORTED",
  "EAGAIN",
  "EWOULDBLOCK",
  "ETIMEDOUT"
])

/** Whether an error the listener emits is one Go's Serve would retry. */
export const temporaryAcceptError = (err: unknown): boolean => {
  const code = typeof err === "object" && err !== null && "code" in err ? err.code : undefined
  return typeof code === "string" && TEMPORARY_ACCEPT_ERRORS.has(code)
}

export interface ListenOptions {
  readonly host: string
  readonly port: number
  /** Connection caps (none when both are 0). */
  readonly connLimits?: ConnLimits | undefined
  /** Sees how many bytes of each request body anything read (tests). */
  readonly onBodyRead?: ((n: number) => void) | undefined
}

/** The request target as Go's URL.RequestURI gives it: an absolute form becomes its path and query. */
export const requestTarget = (raw: string): string => {
  if (raw.startsWith("/")) return raw
  if (raw === "*") return "*"
  try {
    const u = new URL(raw)
    return u.pathname + u.search
  } catch {
    return raw
  }
}

/**
 * The host a request target names, as net/http's readRequest sets r.Host from the parsed URL: the
 * authority of an absolute form (`GET http://host/path`) or of CONNECT's authority form; undefined
 * for an origin form, which takes the Host header. That host is what the loopback and same-origin
 * checks read, so a Host header can't stand in for the host the target names.
 */
export const targetHost = (method: string, raw: string): string | undefined => {
  if (raw.startsWith("/") || raw === "*") return undefined
  if (method === "CONNECT") return raw === "" ? undefined : raw
  const m = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?]*)/.exec(raw)
  if (m === null) return undefined
  const authority = m[1] ?? ""
  const host = authority.slice(authority.lastIndexOf("@") + 1)
  return host === "" ? undefined : host
}

/** How long a connection closed with its request unread waits before it goes (Go's rstAvoidanceDelay). */
const RST_AVOIDANCE_MS = 500

/** Whether a request has a body to guard (Go: Body != NoBody). */
const hasBody = (req: http.IncomingMessage): boolean => {
  if (req.headers["transfer-encoding"] !== undefined) return true
  const n = req.headers["content-length"]
  return n !== undefined && n !== "0"
}

/**
 * A node request's body as a web stream, each read counted when asked. A client that waits for
 * permission to send (Expect: 100-continue) is asked when the body is first read, as Go asks it.
 */
const bodyOf = (
  req: http.IncomingMessage,
  onRead: ((n: number) => void) | undefined,
  askToSend: (() => void) | undefined
): ReadableStream<Uint8Array> => {
  // Readable.toWeb types its chunks as unknown; an IncomingMessage without an encoding gives Buffers.
  const web = Readable.toWeb(req) as ReadableStream<Uint8Array>
  if (onRead === undefined && askToSend === undefined) return web
  const reader = web.getReader()
  let asked = false
  return new ReadableStream<Uint8Array>(
    {
      pull: async (c) => {
        if (!asked) {
          asked = true
          askToSend?.()
        }
        const r = await reader.read()
        if (r.done) return c.close()
        onRead?.(r.value.length)
        c.enqueue(r.value)
      },
      cancel: (reason) => reader.cancel(reason)
    },
    { highWaterMark: 0 }
  )
}

/** The web Request of a node request, its body read through guard. */
const webRequest = (req: http.IncomingMessage, body: ReadableStream<Uint8Array> | undefined, signal: AbortSignal) => {
  const method = req.method ?? "GET"
  const headers = new Headers()
  const raw = req.rawHeaders
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const k = raw[i] ?? ""
    const v = raw[i + 1] ?? ""
    try {
      headers.append(k, v)
    } catch {
      // A header the fetch API won't hold is not one any route reads.
    }
  }
  const named = targetHost(method, req.url ?? "/")
  if (named !== undefined) headers.set("host", named)
  const init: RequestInit & { duplex?: "half" } = { method, headers, signal }
  if (body !== undefined && method !== "GET" && method !== "HEAD") {
    init.body = body
    init.duplex = "half"
  }
  return new Request(INNER_ORIGIN + "/", init)
}

/** Serves the gateway on host:port until the scope closes (then shuts down at once). */
export const listen = (server: Server, opts: ListenOptions): Effect.Effect<Listening, ListenError, Scope.Scope> =>
  Effect.gen(function* () {
    const context = yield* Effect.context<never>()
    const limits = server.limits
    let active = 0
    const idle: Array<() => void> = []
    let closed = false
    // Go's ReadHeaderTimeout and IdleTimeout, kept here: node checks its own only every 30 s, and Bun
    // not at all. A connection waits readHeader for its first request, and idle for each next one.
    const waits = new WeakMap<net.Socket, ReturnType<typeof setTimeout>>()
    const wait = (socket: net.Socket, ms: number) => {
      stopWaiting(socket)
      if (ms > 0 && !socket.destroyed)
        waits.set(
          socket,
          setTimeout(() => socket.destroy(), ms)
        )
    }
    const stopWaiting = (socket: net.Socket) => {
      const t = waits.get(socket)
      if (t !== undefined) clearTimeout(t)
      waits.delete(socket)
    }
    const onRequest = (req: http.IncomingMessage, res: http.ServerResponse, expectContinue = false): void => {
      const socket = req.socket
      stopWaiting(socket)
      res.on("finish", () => {
        if (res.shouldKeepAlive && !socket.destroyed) wait(socket, limits.idle)
      })
      // As the header goes out, what the handler left of the body is read (up to Go's bound), so the
      // connection can carry the next request; guard is set below, before any handler runs.
      const length = Number(req.headers["content-length"])
      const nc = nodeConn(res, () =>
        discardUnread(guard, Number.isSafeInteger(length) && length >= 0 ? length : undefined, expectContinue)
      )
      const ac = new AbortController()
      res.on("close", () => {
        if (res.writableFinished) return
        ac.abort()
        guard?.connectionGone()
      })
      const sock = req.socket
      const peer =
        sock.remoteAddress === undefined ? undefined : joinHostPort(sock.remoteAddress, String(sock.remotePort ?? 0))
      const local =
        sock.localAddress === undefined ? undefined : { address: sock.localAddress, port: sock.localPort ?? 0 }
      const onRead = opts.onBodyRead
      // What the drain of a refused body reads is not a handler using the body (route_matrix_test's fromRejectionDrain).
      const counted = onRead === undefined ? undefined : (n: number) => guard?.isDraining === true || onRead(n)
      const askToSend = expectContinue
        ? () => {
            res.writeContinue()
          }
        : undefined
      const guard: BodyGuard | undefined = hasBody(req)
        ? new BodyGuard(bodyOf(req, counted, askToSend), limits)
        : undefined
      const web = webRequest(
        req,
        req.method === "GET" || req.method === "HEAD" ? undefined : guard?.stream(),
        ac.signal
      )
      const sreq = HttpServerRequest.fromWeb(web).modify({
        url: requestTarget(req.url ?? "/"),
        remoteAddress: sock.remoteAddress === undefined ? Option.none() : Option.some(sock.remoteAddress)
      })
      // Once shutting down, no connection is kept for another request.
      if (closed) nc.conn.headers.set("Connection", "close")
      const ex = newExchange({ peer, local, tls: false, signal: ac.signal })
      const exchange = Effect.gen(function* () {
        const out = yield* server.serve(nc.conn, sreq, ex, guard)
        if (out.abort) return nc.abort()
        yield* nc.end()
        // What a handler left unread of the body is not read again: the connection goes. As Go's
        // closeWriteAndWait, the answer is sent and the write side closed first, and the socket is only
        // destroyed a moment later: closing with unread data sends a reset that can lose the answer.
        if (guard !== undefined && !guard.done) {
          sock.end()
          setTimeout(() => sock.destroy(), RST_AVOIDANCE_MS).unref()
        }
      })
      active++
      Effect.runForkWith(context)(
        Effect.ensuring(
          exchange,
          Effect.sync(() => {
            active--
            if (active === 0) for (const w of idle.splice(0)) w()
          })
        )
      )
    }
    const httpServer = http.createServer(
      { maxHeaderSize: limits.maxHeaderBytes, requestTimeout: 0, keepAlive: true },
      onRequest
    )
    httpServer.headersTimeout = limits.readHeader
    httpServer.keepAliveTimeout = limits.idle
    // A client waiting to be asked for its body is asked only when a handler reads it, so a refusal
    // goes out without it (Go's expectContinueReader).
    httpServer.on("checkContinue", (req: http.IncomingMessage, res: http.ServerResponse) => onRequest(req, res, true))
    // node hands CONNECT to its own event; Go serves it like any request (its path is not cleaned), and the
    // connection closes after the answer.
    httpServer.on("connect", (req: http.IncomingMessage, socket: net.Socket) => {
      const res = new http.ServerResponse(req)
      res.shouldKeepAlive = false
      res.assignSocket(socket)
      res.on("finish", () => socket.end())
      onRequest(req, res)
    })
    // As net/http answers a request it can't read: headers over the limit are a 431, anything else a 400.
    httpServer.on("clientError", (err: Error & { readonly code?: string }, socket: net.Socket) => {
      if (!socket.writable) return void socket.destroy()
      const status = err.code === "HPE_HEADER_OVERFLOW" ? "431 Request Header Fields Too Large" : "400 Bad Request"
      socket.end(`HTTP/1.1 ${status}\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n${status}`)
    })
    const listener = net.createServer({ pauseOnConnect: false })
    const address = joinHostPort(opts.host, String(opts.port))
    yield* Effect.callback<void, ListenError>((resume) => {
      const onError = (cause: unknown) => resume(Effect.fail(new ListenError({ address, cause })))
      listener.once("error", onError)
      listener.listen({ host: opts.host, port: opts.port }, () => {
        listener.off("error", onError)
        resume(Effect.void)
      })
    })
    // After it listens, an error the listener emits is the run's to answer (and never an uncaught one).
    const failure = yield* Deferred.make<unknown>()
    listener.on("error", (err: unknown) => {
      if (!closed && !temporaryAcceptError(err)) Deferred.doneUnsafe(failure, Effect.succeed(err))
    })
    yield* limitConnections(listener, opts.connLimits ?? { global: 0, perIp: 0 }, (socket) => {
      wait(socket, limits.readHeader)
      socket.once("close", () => stopWaiting(socket))
      httpServer.emit("connection", socket)
    })
    const bound = listener.address()
    const port = typeof bound === "object" && bound !== null ? bound.port : opts.port
    const boundAddress = typeof bound === "object" && bound !== null ? bound.address : opts.host
    const shutdown = (ms: number): Effect.Effect<void> =>
      Effect.callback<void>((resume) => {
        if (closed) return resume(Effect.void)
        closed = true
        listener.close()
        httpServer.closeIdleConnections()
        const timer = setTimeout(() => {
          httpServer.closeAllConnections()
          resume(Effect.void)
        }, ms)
        const done = () => {
          clearTimeout(timer)
          httpServer.closeAllConnections()
          resume(Effect.void)
        }
        if (active === 0) done()
        else idle.push(done)
      })
    yield* Effect.addFinalizer(() => shutdown(0))
    return {
      address: joinHostPort(boundAddress, String(port)),
      port,
      bound: { address: boundAddress, port },
      shutdown,
      failed: Deferred.await(failure)
    }
  })
