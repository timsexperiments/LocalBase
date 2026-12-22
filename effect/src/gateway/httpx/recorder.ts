// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a request came to, as its answer leaves. A {@link Recorder} stands between a handler and the
 * {@link Conn}: it keeps the status, the start of an error body, who the request acted as, what the
 * handler knew for usage, and whether the client got the whole answer. Each piece of an answer has
 * its own write deadline, so a client that has stopped reading is let go.
 */
import { Context, Effect } from "effect"
import type { Principal } from "../../auth/auth.ts"
import { utf8Text } from "./encode.ts"
import { decodeBody } from "./json.ts"
import { WRITE_PIECE } from "./limits.ts"
import type { BodyGuard } from "./limits.ts"
import { isObject } from "../../shared/guards.ts"

/** What a write did: how much got out, and the error that stopped it, if any. */
export interface WriteResult {
  readonly n: number
  readonly error?: unknown
}

/** A flush that can't be done on this connection. */
export class NotSupported extends Error {
  constructor() {
    super("feature not supported")
    this.name = "NotSupported"
  }
}

/** The connection an answer goes out on. */
export interface Conn {
  readonly headers: Headers
  writeHeader(status: number): void
  write(b: Uint8Array): Effect.Effect<WriteResult>
  /** Sends what is buffered. Absent: the connection has no flush. */
  readonly flush?: (() => Effect.Effect<{ readonly error?: unknown }>) | undefined
  /** Sets the time (ms since the epoch) by which the next write must be out. Absent: no deadlines. */
  readonly setWriteDeadline?: ((at: number) => void) | undefined
}

/** What a handler knows that the middleware cannot see. */
export interface UsageNote {
  model: string
  /** The model came from a lease, so the gateway resolved it. */
  trusted: boolean
  outcome: string
  status: number
  in: number
  out: number
  hasTokens: boolean
  /** Queue time in ms. */
  queue: number
}

const ERR_SNIFF_BYTES = 8 << 10

/** An error body's envelope type and code, "" when it has none. */
export const errorKindOf = (body: Uint8Array | string): { readonly type: string; readonly code: string } => {
  const decoded = decodeBody(typeof body === "string" ? body : utf8Text(body))
  const value = decoded?.value
  const error = isObject(value) && isObject(value["error"]) ? value["error"] : {}
  const { type, code } = error
  return {
    type: typeof type === "string" ? type : "",
    code: typeof code === "string" || typeof code === "number" ? String(code) : ""
  }
}

/** One request's answer, as it leaves. */
export class Recorder {
  status = 0
  auth: Principal | undefined = undefined
  /** undefined: no body, or no connection. */
  body: BodyGuard | undefined = undefined
  /** The 408 is being written, past discarding. */
  timeoutAnswer = false
  /** The client didn't get the whole answer. */
  sendFailed = false
  /** What the handler knew, for the hourly usage totals. */
  readonly usage: UsageNote = {
    model: "",
    trusted: false,
    outcome: "",
    status: 0,
    in: 0,
    out: 0,
    hasTokens: false,
    queue: 0
  }
  private errBody = new Uint8Array(0)
  /** Set by sendsWithin: each piece's deadline. A recorder made for something inside the gateway has none. */
  private writeStall: number | undefined = undefined

  constructor(readonly conn: Conn) {}

  headers(): Headers {
    return this.conn.headers
  }

  /**
   * What the request came to. A status is sent before the answer, so a client that went away or
   * stopped reading partway through an answer is a 499, whatever was sent first. An error stays the
   * error it was.
   */
  finalStatus(): number {
    const status = this.status === 0 ? 200 : this.status
    return this.sendFailed && status < 400 ? 499 : status
  }

  /** Gives each piece of the answer this long (ms) to leave. */
  sendsWithin(stall: number): void {
    this.writeStall = stall
  }

  /** Starts the deadline for what is about to be sent. Silence between writes costs nothing. */
  armWrite(): void {
    if (this.writeStall !== undefined) this.conn.setWriteDeadline?.(Date.now() + this.writeStall)
  }

  /**
   * A request whose body deadline passed before any answer started. Whatever the handler makes of the
   * failed read, the answer is a 408.
   */
  discarding(): boolean {
    return this.status === 0 && !this.timeoutAnswer && this.body !== undefined && this.body.expired
  }

  writeHeader(code: number): void {
    if (this.discarding()) return
    if (this.status === 0) {
      this.status = code
      // A refusal does not wait for a body it has not read.
      if (code >= 400 && this.body !== undefined && !this.body.done) this.conn.headers.set("Connection", "close")
    }
    this.conn.writeHeader(code)
  }

  write(b: Uint8Array): Effect.Effect<WriteResult> {
    if (this.discarding()) return Effect.succeed({ n: b.length })
    if (this.status === 0) this.status = 200
    if (this.status >= 400 && this.errBody.length < ERR_SNIFF_BYTES) {
      const take = b.subarray(0, ERR_SNIFF_BYTES - this.errBody.length)
      const next = new Uint8Array(this.errBody.length + take.length)
      next.set(this.errBody)
      next.set(take, this.errBody.length)
      this.errBody = next
    }
    return this.send(b)
  }

  /** Writes an answer in pieces, each with its own deadline. */
  private send(whole: Uint8Array): Effect.Effect<WriteResult> {
    if (this.writeStall === undefined) return this.conn.write(whole)
    const self = this
    return Effect.gen(function* () {
      let sent = 0
      let rest = whole
      for (;;) {
        const piece = rest.subarray(0, WRITE_PIECE)
        self.armWrite()
        const r = yield* self.conn.write(piece)
        sent += r.n
        rest = rest.subarray(piece.length)
        if (r.error !== undefined || rest.length === 0) {
          self.sendFailed = self.sendFailed || sent < whole.length
          return r.error === undefined ? { n: sent } : { n: sent, error: r.error }
        }
      }
    })
  }

  /**
   * Sends what is buffered. A flush that doesn't get out before the write deadline is a failed send,
   * as a short write is: the handler may see the client's cancel before it writes again, so nothing
   * else would record it.
   */
  flush(): Effect.Effect<{ readonly error?: unknown }> {
    if (this.discarding()) return Effect.succeed({})
    const flush = this.conn.flush
    // Without deadlines nothing reads a flush's error.
    if (this.writeStall === undefined) return flush === undefined ? Effect.succeed({}) : Effect.as(flush(), {})
    if (flush === undefined) return Effect.succeed({ error: new NotSupported() })
    this.armWrite()
    return Effect.map(flush(), (r) => {
      if (r.error !== undefined && !(r.error instanceof NotSupported)) this.sendFailed = true
      return r
    })
  }

  /** The error envelope's type and code ("" when the response is not one). */
  errorKind(): { readonly type: string; readonly code: string } {
    return errorKindOf(this.errBody)
  }
}

/** The request's Recorder, provided by the gateway's middleware. */
export const CurrentRecorder: Context.Reference<Recorder | undefined> = Context.Reference<Recorder | undefined>(
  "localbase/gateway/httpx/Recorder",
  { defaultValue: () => undefined }
)

/** The request's usage note, or undefined outside a recorded request. */
export const noteFrom: Effect.Effect<UsageNote | undefined> = Effect.map(CurrentRecorder, (r) => r?.usage)

/** Records who the request acts as; an authenticated caller gets the longer upload budget. */
export const setAuth = (p: Principal): Effect.Effect<void> =>
  Effect.map(CurrentRecorder, (rec) => {
    if (rec === undefined) return
    rec.auth = p
    if (p.kind !== "anonymous") rec.body?.authenticated()
  })

/** Gives the request's caller the longer upload budget. */
export const markAuthenticated: Effect.Effect<void> = Effect.map(CurrentRecorder, (rec) => {
  rec?.body?.authenticated()
})

/**
 * A connection whose answer is a web stream, for Bun to send. A piece has left once the server has
 * taken it from the stream; it stops taking when the socket is full, so a write or flush that waits
 * past the write deadline fails. Without a deadline it waits as long as it takes.
 */
export const streamConn = (): {
  readonly conn: Conn
  readonly body: ReadableStream<Uint8Array>
  /** The status the handler wrote (0 before it wrote one). */
  readonly status: () => number
  /** Ends the answer. */
  readonly end: () => void
} => {
  let status = 0
  let deadline: number | undefined = undefined
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let cancelled: unknown = undefined
  const waiters = new Set<() => void>()
  const wake = () => {
    for (const w of [...waiters]) w()
  }
  const body = new ReadableStream<Uint8Array>(
    {
      start: (c) => {
        controller = c
      },
      pull: () => wake(),
      cancel: (reason) => {
        cancelled = reason ?? new Error("the client went away")
        wake()
      }
    },
    new CountQueuingStrategy({ highWaterMark: 1 })
  )
  /** Waits until the stream holds at most `queued` chunks; false when the deadline passes or the client left. */
  const until = (queued: number) =>
    Effect.callback<boolean>((resume) => {
      const check = () => {
        if (cancelled !== undefined) return finish(false)
        if ((controller.desiredSize ?? 0) >= 1 - queued) return finish(true)
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (ok: boolean) => {
        waiters.delete(check)
        clearTimeout(timer)
        resume(Effect.succeed(ok))
      }
      waiters.add(check)
      if (deadline !== undefined) timer = setTimeout(() => finish(false), Math.max(0, deadline - Date.now()))
      check()
      return Effect.sync(() => {
        waiters.delete(check)
        clearTimeout(timer)
      })
    })
  const stalled = () => (cancelled !== undefined ? cancelled : new Error("i/o timeout"))
  const conn: Conn = {
    headers: new Headers(),
    writeHeader: (code) => {
      if (status === 0) status = code
    },
    write: (b) =>
      Effect.map(until(0), (ok) => {
        if (!ok) return { n: 0, error: stalled() }
        if (status === 0) status = 200
        controller.enqueue(b.slice())
        return { n: b.length }
      }),
    flush: () => Effect.map(until(0), (ok) => (ok ? {} : { error: stalled() })),
    setWriteDeadline: (at) => {
      deadline = at
    }
  }
  const end = () => {
    if (cancelled !== undefined) return
    try {
      controller.close()
    } catch {
      // Already closed.
    }
  }
  return { conn, body, status: () => status, end }
}
