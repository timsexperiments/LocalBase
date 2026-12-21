// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What one request can cost the gateway (internal/gateway/httpx/limits.go, DESIGN §31.1). A caller
 * who has not authenticated gets a short deadline for its whole body. Once it has authenticated, an
 * upload only has to keep moving, so a phone on a slow link can finish.
 *
 * Go sets these as read deadlines on the connection. Bun has none per request, so a request's body
 * is read through a {@link BodyGuard}, which races each read against the same deadline and stops the
 * body when it passes.
 */
import { Effect } from "effect"
import { goEqualFold, type HeaderSource, header } from "../../auth/web.ts"

/** Durations are in milliseconds. Zero (or absent) values take the defaults. */
export interface Limits {
  /** How long a request may take to send its headers. */
  readonly readHeader: number
  /**
   * How long a keep-alive connection may wait for its next request. Keep it above 90 s, cloudflared's
   * default keep-alive to its origin: below that, the gateway closes connections the tunnel still
   * expects to reuse.
   */
  readonly idle: number
  /** Bounds a request's headers. */
  readonly maxHeaderBytes: number
  /** How long a request may take to send its body until it has authenticated. */
  readonly preAuthBody: number
  /** How long an authenticated upload may go without progress. */
  readonly uploadStall: number
  /** Bounds an authenticated upload however well it progresses. */
  readonly uploadTotal: number
  /** refusedDrain and refusedDrainBytes bound what is read of a refused request's body before answering. */
  readonly refusedDrain: number
  readonly refusedDrainBytes: number
  /**
   * How long each piece of an answer may take to leave. A client that has stopped reading keeps what
   * its request holds, such as a generation, until this passes.
   */
  readonly writeStall: number
}

/**
 * How much of an answer has one deadline. At a minute for each, a client has to read about 1 KiB/s to
 * keep up, however long the answer is.
 */
export const WRITE_PIECE = 64 << 10

const SECOND = 1000
const MINUTE = 60 * SECOND

/** The limits of a gateway that sets none. */
export const DEFAULT_LIMITS: Limits = {
  readHeader: 30 * SECOND,
  idle: 2 * MINUTE,
  maxHeaderBytes: 64 << 10,
  preAuthBody: 30 * SECOND,
  // A 25 MiB upload at 0.5 Mbit/s takes about 7 minutes.
  uploadStall: 2 * MINUTE,
  uploadTotal: 60 * MINUTE,
  refusedDrain: 2 * SECOND,
  refusedDrainBytes: 1 << 20,
  writeStall: MINUTE
}

/** Each limit set above zero, the default for the rest. */
export const withDefaults = (l: Partial<Limits>): Limits => {
  const out: Record<keyof Limits, number> = { ...DEFAULT_LIMITS }
  for (const k of Object.keys(DEFAULT_LIMITS) as Array<keyof Limits>) {
    const v = l[k]
    if (v !== undefined && v > 0) out[k] = v
  }
  return out
}

/**
 * The server-wide part of the limits, as Bun.serve takes it (Go's Limits.Apply). Bun's idle timeout
 * is in whole seconds, at most 255. It has no header deadline or header size option: its header
 * limit is the runtime's own (`--max-http-header-size`).
 */
export const serveOptions = (l: Partial<Limits>): { readonly idleTimeout: number } => ({
  idleTimeout: Math.min(255, Math.max(1, Math.ceil(withDefaults(l).idle / SECOND)))
})

/** A read that passed the body's deadline (os.ErrDeadlineExceeded). */
export class DeadlineExceeded extends Error {
  constructor() {
    super("i/o timeout")
    this.name = "DeadlineExceeded"
  }
}

/** A read of a body whose connection went before it ended (Go's io.ErrUnexpectedEOF from the conn). */
export class BodyGone extends Error {
  constructor() {
    super("unexpected EOF")
    this.name = "BodyGone"
  }
}

/** What the guard needs of a stream's reader. */
interface ChunkReader {
  read(): Promise<
    | { readonly done: true; readonly value?: Uint8Array | undefined }
    | { readonly done: false; readonly value: Uint8Array }
  >
  cancel(reason?: unknown): Promise<void>
}

/**
 * A request body whose read deadline follows the request: short until the caller authenticates, then
 * moving with each read, never past `uploadTotal` from the start. A read that passes it fails with
 * {@link DeadlineExceeded}, and so does every read after it: the body is stopped, as Go's connection
 * is.
 */
export class BodyGuard {
  private readonly reader: ChunkReader
  private deadline: number
  private authed = false
  private draining = false
  /** Something has read from the body. */
  touched = false
  /** How many bytes of the body have been read (what Go's body has taken off its Content-Length). */
  received = 0
  /** Sees each piece a handler reads (the audit's bounded copy of the body); not the drain's. */
  onRead: ((chunk: Uint8Array) => void) | undefined = undefined
  /** The body has ended. */
  done = false
  /** Its deadline passed while a handler was reading it. */
  expired = false
  private dead = false
  private gone = false
  private wakeGone: (() => void) | undefined = undefined

  constructor(
    source: ReadableStream<Uint8Array>,
    readonly limits: Limits,
    readonly started: number = Date.now()
  ) {
    this.reader = source.getReader()
    this.deadline = started + limits.preAuthBody
  }

  private extend(): void {
    this.deadline = Math.min(Date.now() + this.limits.uploadStall, this.started + this.limits.uploadTotal)
  }

  /** The caller authenticated: give it the longer budget. */
  authenticated(): void {
    if (this.done || this.authed) return
    this.authed = true
    this.extend()
  }

  /** The next chunk, or undefined at the end. Fails with DeadlineExceeded once the deadline passes. */
  async read(): Promise<Uint8Array | undefined> {
    this.touched = true
    if (this.done) return undefined
    const fail = (): never => {
      if (!this.draining) this.expired = true
      if (!this.dead) {
        this.dead = true
        this.reader.cancel().catch(() => {})
      }
      throw new DeadlineExceeded()
    }
    if (this.gone) throw new BodyGone()
    const left = this.deadline - Date.now()
    if (this.dead || left <= 0) return fail()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), left)
    })
    const gone = new Promise<"gone">((resolve) => {
      this.wakeGone = () => resolve("gone")
    })
    try {
      const r = await Promise.race([this.reader.read(), timeout, gone])
      if (r === "gone" || this.gone) throw new BodyGone()
      if (r === "timeout") return fail()
      if (r.done) {
        this.done = true
        return undefined
      }
      this.received += r.value.length
      if (r.value.length > 0 && this.authed && !this.draining) this.extend()
      if (!this.draining) this.onRead?.(r.value)
      return r.value
    } finally {
      clearTimeout(timer)
      this.wakeGone = undefined
    }
  }

  /**
   * The connection went before the body ended: a read waiting for more fails now, as Go's read from a
   * closed connection does, rather than at its deadline, so nothing waits on a client that left.
   */
  connectionGone(): void {
    if (this.done || this.gone) return
    this.gone = true
    this.dead = true
    this.wakeGone?.()
    this.reader.cancel().catch(() => {})
  }

  /** The body as a stream that reads through the guard. */
  stream(): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          const chunk = await this.read()
          if (chunk === undefined) controller.close()
          else controller.enqueue(chunk)
        },
        cancel: () => this.reader.cancel().catch(() => {})
      },
      // Nothing is read until a handler asks: a stream that filled its queue would read a body no one wanted.
      { highWaterMark: 0 }
    )
  }

  /** Whether what is read now is the drain of a refused request's body, not a handler's read. */
  get isDraining(): boolean {
    return this.draining
  }

  /** Starts the bounded drain of a refused request's body. */
  startDrain(): void {
    this.draining = true
    this.deadline = Date.now() + this.limits.refusedDrain
  }

  /** Starts reading what a handler left of the body, under the deadline it had (discardUnread). */
  startDiscard(): void {
    this.draining = true
  }
}

/** How much of a body a handler left unread is read so its connection can be kept (Go's maxPostHandlerReadBytes). */
export const MAX_POST_HANDLER_READ_BYTES = 256 << 10

/**
 * What net/http (Go 1.26, server.go writeHeader and transfer.go body.Close) does as an answer's
 * header goes out when the handler left some of the body unread. The gateway's bodyGuard replaces
 * only r.Body; net/http keeps its own body (w.reqBody) and Expect reader (w.ecReader), so the stock
 * rules apply unchanged:
 * - the client sent `Expect: 100-continue` and the body has not ended: close, reading nothing,
 *   whether or not the 100 was sent (w.ecReader != nil && w.reqBody.bodyRemains());
 * - a Content-Length body with MAX_POST_HANDLER_READ_BYTES or more still to come: close, reading
 *   nothing (unreadDataSizeLocked, what is left, not the whole length, touched or not);
 * - otherwise (less left, or a chunked body): read and throw away up to MAX_POST_HANDLER_READ_BYTES+1
 *   bytes; the connection is kept only if the body ends within the bound, and a failed read closes it.
 * A refused request's body was drained already (drainRefused), and what it left closes the connection.
 * Says whether it must close.
 */
export const discardUnread = (
  guard: BodyGuard | undefined,
  contentLength: number | undefined,
  expectContinue: boolean
): Effect.Effect<{ readonly close: boolean }> =>
  Effect.promise(async () => {
    if (guard === undefined || guard.done) return { close: false }
    const left = contentLength === undefined ? undefined : contentLength - guard.received
    // Go's body sees EOF with the read that takes its last declared byte.
    if (left !== undefined && left <= 0) return { close: false }
    if (expectContinue || guard.isDraining) return { close: true }
    if (left !== undefined && left >= MAX_POST_HANDLER_READ_BYTES) return { close: true }
    guard.startDiscard()
    let n = 0
    try {
      while (n <= MAX_POST_HANDLER_READ_BYTES) {
        const chunk = await guard.read()
        if (chunk === undefined) return { close: false }
        n += chunk.length
      }
    } catch {
      return { close: true }
    }
    return { close: true }
  })

/** Starts a request's deadline (GuardBody). undefined when there is no body. */
export const guardBody = (
  limits: Limits,
  body: ReadableStream<Uint8Array> | null | undefined
): BodyGuard | undefined => (body === null || body === undefined ? undefined : new BodyGuard(body, limits))

/** Reads up to max bytes from a stream, and whether it had more or failed. */
const drainStream = async (stream: ReadableStream<Uint8Array>, max: number): Promise<boolean> => {
  const reader = stream.getReader()
  let n = 0
  try {
    while (n <= max) {
      const r = await reader.read()
      if (r.done) return true
      n += r.value.length
    }
    return false
  } catch {
    return false
  } finally {
    reader.releaseLock()
  }
}

/**
 * Reads a bounded part of what is left of a refused request's body, so a client still sending a small
 * body reads the answer at a request boundary (drainRefused). Says whether the connection must close
 * after the answer: a body that does not end within the bounds costs no more than that.
 */
export const drainRefused = (
  headers: HeaderSource,
  guard: BodyGuard | undefined,
  body?: ReadableStream<Uint8Array> | null
): Effect.Effect<{ readonly close: boolean }> =>
  Effect.promise(async () => {
    if (guard === undefined) {
      if (body === null || body === undefined) return { close: false }
      return { close: !(await drainStream(body, DEFAULT_LIMITS.refusedDrainBytes)) }
    }
    if (guard.done) return { close: false }
    if (goEqualFold(header(headers, "Expect"), "100-continue") && !guard.touched) {
      // The client is waiting to be told to send: nothing to read.
      return { close: true }
    }
    guard.startDrain()
    let n = 0
    try {
      while (n <= guard.limits.refusedDrainBytes) {
        const chunk = await guard.read()
        if (chunk === undefined) return { close: false }
        n += chunk.length
      }
    } catch {
      return { close: true }
    }
    return { close: true }
  })
