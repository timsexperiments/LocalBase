// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a request came to, as its answer leaves (internal/gateway/httpx/recorder.go, usage.go,
 * principal.go's SetAuth, limits.go's MarkAuthenticated).
 *
 * A {@link Recorder} stands between a handler and the connection: it keeps the status, the start of
 * an error body (for the envelope's type and code), who the request acted as, what the handler knew
 * for usage, and whether the client got the whole answer. Each piece of an answer has its own write
 * deadline, so a client that has stopped reading is let go and a slow one isn't.
 *
 * The connection is a {@link Conn}. {@link streamConn} makes one whose answer is a web
 * `ReadableStream`: a piece has left when the server has taken it, and the server stops taking when
 * the client stops reading.
 */
import { Context, Effect } from "effect"
import type { Principal } from "../../auth/auth.ts"
import { tooDeep, utf8Text } from "./gojson.ts"
import { WRITE_PIECE } from "./limits.ts"
import type { BodyGuard } from "./limits.ts"

/** What a write did: how much got out, and the error that stopped it, if any. */
export interface WriteResult {
  readonly n: number
  readonly error?: unknown
}

/** A flush that can't be done on this connection (http.ErrNotSupported). */
export class NotSupported extends Error {
  constructor() {
    super("feature not supported")
    this.name = "NotSupported"
  }
}

/** The connection an answer goes out on (Go's ResponseWriter, with its ResponseController). */
export interface Conn {
  readonly headers: Headers
  writeHeader(status: number): void
  write(b: Uint8Array): Effect.Effect<WriteResult>
  /** Sends what is buffered. Absent: the connection has no flush. */
  readonly flush?: (() => Effect.Effect<{ readonly error?: unknown }>) | undefined
  /** Sets the time (ms since the epoch) by which the next write must be out. Absent: no deadlines. */
  readonly setWriteDeadline?: ((at: number) => void) | undefined
}

/** What a handler knows that the middleware cannot see (usage.go). */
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

/** strconv.FormatFloat(f, 'f', -1, 64): the shortest digits, never an exponent. */
export const formatFloatF = (f: number): string => {
  if (!Number.isFinite(f)) return Number.isNaN(f) ? "NaN" : f > 0 ? "+Inf" : "-Inf"
  if (Object.is(f, -0)) return "-0" // String(-0) drops the sign; Go keeps it
  const s = String(f)
  const e = s.indexOf("e")
  if (e < 0) return s
  const neg = s.startsWith("-")
  const mantissa = s.slice(neg ? 1 : 0, e)
  const exp = Number(s.slice(e + 1))
  const [int = "", frac = ""] = mantissa.split(".")
  const digits = int + frac
  const point = int.length + exp
  let out: string
  if (point <= 0) out = "0." + "0".repeat(-point) + digits
  else if (point >= digits.length) out = digits + "0".repeat(point - digits.length)
  else out = digits.slice(0, point) + "." + digits.slice(point)
  return (neg ? "-" : "") + out
}

const WS = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d

/** Where the JSON value starting at i ends, in text JSON.parse has already accepted. */
const valueEnd = (text: string, i: number): number => {
  let depth = 0
  let inString = false
  for (let j = i; j < text.length; j++) {
    const c = text.charCodeAt(j)
    if (inString) {
      if (c === 0x5c) j++
      else if (c === 0x22) {
        inString = false
        if (depth === 0) return j + 1
      }
    } else if (c === 0x22) inString = true
    else if (c === 0x7b || c === 0x5b) depth++
    else if (c === 0x7d || c === 0x5d) {
      if (depth === 0) return j
      if (--depth === 0) return j + 1
    } else if (depth === 0 && (c === 0x2c || WS(c))) return j
  }
  return text.length
}

/**
 * An object's members in the order Go's decoder visits them, duplicates and all: each key, unescaped,
 * and its value's text. The text is one object JSON.parse has already accepted.
 */
const membersOf = (text: string): Array<readonly [string, string]> => {
  const out: Array<readonly [string, string]> = []
  let i = text.indexOf("{") + 1
  const skip = () => {
    while (i < text.length && WS(text.charCodeAt(i))) i++
  }
  for (;;) {
    skip()
    if (text[i] !== '"') return out
    const keyEnd = valueEnd(text, i)
    const key: unknown = JSON.parse(text.slice(i, keyEnd))
    i = keyEnd
    skip()
    i++ // the colon
    skip()
    const end = valueEnd(text, i)
    out.push([typeof key === "string" ? key : "", text.slice(i, end)])
    i = end
    skip()
    if (text[i] !== ",") return out
    i++
  }
}

/** Go's field match for these all-lowercase ASCII names: exact, or equal under case folding. */
const names = (key: string, name: string): boolean =>
  key.length === name.length && key.replace(/[A-Z]/g, (c) => c.toLowerCase()) === name

/** A number Go's float64 cannot hold (JSON.parse made it infinite): Unmarshal into any fails. */
const overflows = (v: unknown): boolean => {
  if (typeof v === "number") return !Number.isFinite(v)
  if (Array.isArray(v)) return v.some(overflows)
  if (typeof v === "object" && v !== null) return Object.values(v).some(overflows)
  return false
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/**
 * An error body's envelope type and code ("" when it is not one), as Go's json.Unmarshal into
 * `struct{ Error *struct{ Type, Code any } }` reads it: members in order, each key matching a field
 * exactly or case-insensitively, a later one overwriting an earlier (and merging into the error
 * struct already there; null clears it), and any value of the wrong type failing the whole read.
 */
export const errorKindOf = (body: Uint8Array | string): { readonly type: string; readonly code: string } => {
  const none = { type: "", code: "" }
  const text = typeof body === "string" ? body : utf8Text(body)
  if (text === "" || tooDeep(text)) return none
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return none
  }
  // Anything but an object (or null, which leaves Error nil) is an error.
  if (!isObject(v)) return none
  let err: { type: unknown; code: unknown } | undefined
  for (const [key, valueText] of membersOf(text)) {
    if (!names(key, "error")) continue
    const ev: unknown = JSON.parse(valueText)
    if (ev === null) {
      err = undefined
      continue
    }
    if (!isObject(ev)) return none
    err ??= { type: null, code: null }
    for (const [k, t] of membersOf(valueText)) {
      const field = names(k, "type") ? "type" : names(k, "code") ? "code" : undefined
      if (field === undefined) continue
      const x: unknown = JSON.parse(t)
      if (overflows(x)) return none
      err[field] = x
    }
  }
  if (err === undefined) return none
  const { type: t, code: c } = err
  return {
    type: typeof t === "string" ? t : "",
    code: typeof c === "string" ? c : typeof c === "number" ? formatFloatF(c) : ""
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
  /** What the handler knew, for the hourly totals (DESIGN §32). */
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
    // Without deadlines a flush is only a flush, and nothing reads its error (http.Flusher).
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

/** The request's Recorder (Go's RecKey): the gateway's middleware provides it. */
export const CurrentRecorder: Context.Reference<Recorder | undefined> = Context.Reference<Recorder | undefined>(
  "localbase/gateway/httpx/Recorder",
  { defaultValue: () => undefined }
)

/** The request's usage note (NoteFrom), or undefined outside a recorded request. */
export const noteFrom: Effect.Effect<UsageNote | undefined> = Effect.map(CurrentRecorder, (r) => r?.usage)

/** Records who the request acts as; an authenticated caller gets the longer upload budget (SetAuth). */
export const setAuth = (p: Principal): Effect.Effect<void> =>
  Effect.map(CurrentRecorder, (rec) => {
    if (rec === undefined) return
    rec.auth = p
    if (p.kind !== "anonymous") rec.body?.authenticated()
  })

/** Gives the request's caller the longer upload budget (MarkAuthenticated). */
export const markAuthenticated: Effect.Effect<void> = Effect.map(CurrentRecorder, (rec) => {
  rec?.body?.authenticated()
})

/**
 * A connection whose answer is a web stream, for Bun to send. A piece has left once the server has
 * taken it from the stream; it stops taking when the socket is full, so a write or flush that waits
 * past the write deadline fails, as Go's does. Without a deadline it waits as long as it takes.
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
