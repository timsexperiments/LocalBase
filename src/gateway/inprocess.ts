// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Requests made inside the gateway: the UI's in-process calls and a detached run's inner request. */
import { Effect, Fiber, Option } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import type { Principal } from "../auth/auth.ts"
import { sizeText } from "../memory/gib.ts"
import { bufferConn, pipeConn } from "./conn.ts"
import { CurrentExchange, INNER_ORIGIN, newExchange } from "./exchange.ts"
import * as ApiError from "./httpx/errors.ts"
import { BrowserPrincipal } from "./httpx/principal.ts"
import { Recorder } from "./httpx/recorder.ts"
import { handleRequest, type Pipeline } from "./pipeline.ts"
import type { InnerHandler } from "./runs/innerRequest.ts"
import { writeResponse } from "./write.ts"

export interface CallResult {
  readonly status: number
  readonly headers: Headers
  readonly body: Uint8Array
}

/**
 * Runs an API route in process as the signed-in browser principal: the same validation, permissions,
 * admission and errors as an API client gets. limit is the most of a response it holds.
 */
export const callInProcess = (
  pipeline: Pipeline,
  limit: number,
  p: Principal | undefined,
  method: string,
  path: string,
  contentType: string,
  body: Uint8Array = new Uint8Array(0)
): Effect.Effect<CallResult> =>
  Effect.gen(function* () {
    const headers: Record<string, string> = { host: "localhost", "content-length": String(body.length) }
    if (contentType !== "") headers["content-type"] = contentType
    const bodied = method !== "GET" && method !== "HEAD"
    const ex = newExchange({ peer: "127.0.0.1:0" })
    // The body is read as a client's is, through the exchange's taps (the audit's copy of it).
    const stream = new ReadableStream<Uint8Array>({
      pull: (c) => {
        if (body.length > 0) {
          for (const t of ex.taps) t(body)
          c.enqueue(body)
        }
        c.close()
      }
    })
    const req = HttpServerRequest.fromWeb(
      new Request(INNER_ORIGIN + path, { method, headers, ...(bodied ? { body: stream, duplex: "half" } : {}) })
    ).modify({ url: path, remoteAddress: Option.some("127.0.0.1") })
    const b = bufferConn(limit)
    yield* handleRequest(pipeline, b.conn, req, ex).pipe(Effect.provideService(BrowserPrincipal, p))
    if (!b.over()) return { status: b.status() === 0 ? 200 : b.status(), headers: b.conn.headers, body: b.body() }
    const over = bufferConn(0)
    const error = ApiError.upstreamFailure(
      `The response is larger than ${sizeText(limit)}, more than an in-app call can hold.`
    )
    yield* writeResponse(new Recorder(over.conn), req, ApiError.toResponse(error))
    return { status: over.status(), headers: over.conn.headers, body: over.body() }
  })

/** The gateway as a detached run's inner handler: a whole request, its answer read as a stream. */
export const runHandler = (pipeline: Pipeline): InnerHandler =>
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const outer = yield* CurrentExchange
    const signal = req.source instanceof Request ? req.source.signal : undefined
    const ex = newExchange({ peer: outer?.peer, local: outer?.local, tls: outer?.tls ?? false, signal })
    const pc = pipeConn()
    const serve = handleRequest(pipeline, pc.conn, req, ex).pipe(Effect.ensuring(Effect.sync(() => pc.end())))
    const fiber = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const serving = yield* Effect.forkDetach(serve, { startImmediately: true })
        yield* restore(pc.started).pipe(Effect.onInterrupt(() => Fiber.interrupt(serving)))
        return serving
      })
    )
    const headers: Record<string, string> = {}
    pc.conn.headers.forEach((v, k) => {
      headers[k] = v
    })
    const reader = pc.body.getReader()
    const cancelling = new ReadableStream<Uint8Array>({
      pull: async (c) => {
        const r = await reader.read()
        if (r.done) c.close()
        else c.enqueue(r.value)
      },
      cancel: async (reason) => {
        await reader.cancel(reason)
        fiber.interruptUnsafe()
      }
    })
    return HttpServerResponse.raw(cancelling, { status: pc.status() === 0 ? 200 : pc.status(), headers })
  })
