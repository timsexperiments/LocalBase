// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Where a gateway answer goes (Go's ResponseWriter for each way a request arrives):
 *
 * - {@link nodeConn}: a client's connection (node:http's ServerResponse), with a write deadline for
 *   each piece, as Go's ResponseController gives the gateway. A piece has left when the socket has
 *   taken it; one that waits past its deadline fails, and the connection is closed.
 * - {@link bufferConn}: an in-process call (call.go's bufferWriter), holding at most a limit.
 * - {@link pipeConn}: a detached run's inner request, read as a web stream (no deadlines: Go's
 *   runWriter supports none).
 */
import { Deferred, Effect, Exit } from "effect"
import type * as http from "node:http"
import { type Conn, streamConn, type WriteResult } from "./httpx/recorder.ts"

/** A write that passed its deadline (os.ErrDeadlineExceeded). */
export class WriteTimeout extends Error {
  constructor() {
    super("i/o timeout")
    this.name = "WriteTimeout"
  }
}

/** The client's connection is gone. */
export class ConnectionClosed extends Error {
  constructor() {
    super("write: broken pipe")
    this.name = "ConnectionClosed"
  }
}

/** A client's connection, with what the server needs besides the Conn. */
export interface NodeConn {
  readonly conn: Conn
  /** Sends the header if nothing was sent, and ends the answer. */
  readonly end: () => Effect.Effect<void>
  /** Breaks the connection (an answer that can't be finished). */
  readonly abort: () => void
  /** The status the handler wrote (0 before it wrote one). */
  readonly status: () => number
}

/** Header values as node:http takes them: each name once, repeated values as an array. */
const nodeHeaders = (h: Headers): Record<string, string | Array<string>> => {
  const out: Record<string, string | Array<string>> = {}
  for (const [k, v] of h.entries()) {
    if (k === "set-cookie") continue
    out[k] = v
  }
  const cookies = h.getSetCookie()
  if (cookies.length > 0) out["set-cookie"] = cookies
  return out
}

/**
 * A Conn over node:http's ServerResponse. beforeHeader runs once, just before the header goes out;
 * when it says close, the answer says Connection: close and the connection ends after it (Go's
 * discard of an unread body as it writes the header).
 */
export const nodeConn = (
  res: http.ServerResponse,
  beforeHeader?: () => Effect.Effect<{ readonly close: boolean }>
): NodeConn => {
  const headers = new Headers()
  let status = 0
  let sent = false
  let deadline: number | undefined = undefined
  let closed = false
  res.on("close", () => {
    closed = true
  })
  let prepared = beforeHeader === undefined
  const prepare: Effect.Effect<void> = Effect.suspend(() => {
    if (prepared || beforeHeader === undefined) return Effect.void
    prepared = true
    return Effect.map(beforeHeader(), ({ close }) => {
      if (close) {
        headers.set("Connection", "close")
        res.shouldKeepAlive = false
      }
    })
  })
  const head = () => {
    if (sent) return
    sent = true
    res.writeHead(status === 0 ? 200 : status, nodeHeaders(headers))
  }
  /**
   * Whether node still holds what was written. Bun's ServerResponse passes everything on to the
   * socket at once and says it drained, so the socket's own buffer is what tells.
   */
  const holding = () => res.writableNeedDrain || (res.socket?.writableNeedDrain ?? false)
  /** Waits until node has sent what it holds; false when the deadline passes or the client left. */
  const drained = (): Effect.Effect<WriteResult["error"]> =>
    Effect.callback<WriteResult["error"]>((resume) => {
      if (closed) return resume(Effect.succeed(new ConnectionClosed()))
      if (!holding()) return resume(Effect.succeed(undefined))
      const sock = res.socket
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = (err: WriteResult["error"]) => {
        clearTimeout(timer)
        res.off("drain", onDrain)
        sock?.off("drain", onDrain)
        res.off("close", onClose)
        resume(Effect.succeed(err))
      }
      const onDrain = () => {
        if (!holding()) done(undefined)
      }
      const onClose = () => done(new ConnectionClosed())
      res.on("drain", onDrain)
      sock?.on("drain", onDrain)
      res.on("close", onClose)
      if (deadline !== undefined) {
        timer = setTimeout(
          () => {
            // A client that stopped reading: the connection goes, as Go's write deadline breaks it.
            res.destroy()
            done(new WriteTimeout())
          },
          Math.max(0, deadline - Date.now())
        )
      }
      return Effect.sync(() => {
        clearTimeout(timer)
        res.off("drain", onDrain)
        sock?.off("drain", onDrain)
        res.off("close", onClose)
      })
    })
  const conn: Conn = {
    headers,
    writeHeader: (code) => {
      if (status === 0) status = code
    },
    write: (b) =>
      Effect.andThen(
        sent ? Effect.void : prepare,
        Effect.suspend(() => {
          if (closed) return Effect.succeed({ n: 0, error: new ConnectionClosed() })
          if (status === 0) status = 200
          head()
          res.write(b)
          return Effect.map(drained(), (error) => (error === undefined ? { n: b.length } : { n: 0, error }))
        })
      ),
    flush: () =>
      Effect.andThen(
        sent ? Effect.void : prepare,
        Effect.suspend(() => {
          if (closed) return Effect.succeed({ error: new ConnectionClosed() })
          head()
          return Effect.map(drained(), (error) => (error === undefined ? {} : { error }))
        })
      ),
    setWriteDeadline: (at) => {
      deadline = at
    }
  }
  return {
    conn,
    status: () => status,
    end: () =>
      Effect.andThen(
        sent ? Effect.void : prepare,
        Effect.callback<void>((resume) => {
          if (closed) return resume(Effect.void)
          if (!sent) {
            if (status === 0) status = 200
            head()
          }
          let done = false
          const finish = () => {
            if (done) return
            done = true
            resume(Effect.void)
          }
          res.end(finish)
          res.once("close", finish)
        })
      ),
    abort: () => {
      res.destroy()
    }
  }
}

/** The response is over what an in-app call holds. */
export class CallTooLarge extends Error {
  constructor() {
    super("the response is over what an in-app call holds")
    this.name = "CallTooLarge"
  }
}

/** An in-process call's answer, held in memory (call.go's bufferWriter); limit 0 is none. */
export const bufferConn = (limit: number) => {
  const headers = new Headers()
  let status = 0
  let chunks: Array<Uint8Array> = []
  let size = 0
  let over = false
  const conn: Conn = {
    headers,
    writeHeader: (code) => {
      if (status === 0) status = code
    },
    write: (b) =>
      Effect.sync(() => {
        if (status === 0) status = 200
        if (over || (limit > 0 && size + b.length > limit)) {
          over = true
          chunks = []
          size = 0
          return { n: 0, error: new CallTooLarge() }
        }
        chunks.push(b.slice())
        size += b.length
        return { n: b.length }
      })
  }
  return {
    conn,
    status: () => status,
    over: () => over,
    body: (): Uint8Array => Buffer.concat(chunks)
  }
}

/**
 * A detached run's inner answer as a web stream: the status and headers are known once the handler
 * has written its header (or its first piece, or ended), and the body is read as it is written.
 */
export const pipeConn = () => {
  const s = streamConn()
  const started = Deferred.makeUnsafe<void>()
  const start = () => Deferred.doneUnsafe(started, Exit.void)
  const conn: Conn = {
    headers: s.conn.headers,
    writeHeader: (code) => {
      s.conn.writeHeader(code)
      start()
    },
    write: (b) => {
      start()
      return s.conn.write(b)
    },
    flush: () => {
      start()
      return s.conn.flush?.() ?? Effect.succeed({})
    }
  }
  return {
    conn,
    body: s.body,
    status: s.status,
    /** Resolves once the answer's status is known. */
    started: Deferred.await(started),
    end: () => {
      start()
      s.end()
    }
  }
}
