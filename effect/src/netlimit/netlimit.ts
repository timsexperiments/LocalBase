// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Caps on open connections (internal/netlimit, DESIGN §31.1).
 *
 * Go wraps the listener. Bun.serve has no hook before a connection reaches HTTP, so here the caps
 * apply to a node:net listener whose connections are then handed to the HTTP server
 * ({@link limitConnections}): one over a cap is answered with a 503 and never reaches HTTP.
 */
import { Effect } from "effect"
import type * as net from "node:net"
import { format, isLoopback, parseAddr, unmap } from "../netguard/addr.ts"

/**
 * Zero means no cap. Connections from loopback do not count against perIp: a tunnel or reverse proxy
 * on this machine connects from loopback on behalf of everyone behind it.
 */
export interface ConnLimits {
  readonly global: number
  readonly perIp: number
}

/** Room for a busy machine: a browser opens about six connections to a host, and a client pool a few dozen. */
export const DefaultConnLimits: ConnLimits = { global: 4096, perIp: 256 }

/**
 * A global cap lowered to fit under the process's open file limit, leaving room for logs, the
 * database, model files and backends.
 */
export const capForFileLimit = (global: number, fileLimit: number): number => {
  const reserve = 128
  const floor = 64
  if (global <= 0 || fileLimit === 0) return global
  if (fileLimit <= reserve + floor) return floor
  const room = fileLimit - reserve
  return global > room ? room : global
}

const BUSY_BODY = `{"error":{"message":"Too many open connections. Try again shortly.","type":"api_error","param":null,"code":"too_busy"}}`

/** The answer to a connection over a cap, written directly: no handler runs for it. */
export const BUSY_RESPONSE = `HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nRetry-After: 5\r\nConnection: close\r\nContent-Length: ${BUSY_BODY.length}\r\n\r\n${BUSY_BODY}`

/**
 * Groups connections by source: an IPv4 address, or an IPv6 /64, which one machine commonly holds
 * whole. Loopback, and anything that isn't an IP address, gets "", which perIp does not count.
 */
export const connKey = (remoteAddress: string | undefined): string => {
  const parsed = remoteAddress === undefined ? undefined : parseAddr(remoteAddress)
  if (parsed === undefined || isLoopback(parsed)) return ""
  const a = unmap(parsed)
  if (a.length === 4) return format(a)
  const masked = a.slice()
  masked.fill(0, 8)
  return format(masked)
}

export type Reason = "global" | "per-ip"

/** Refusals since the last log line, by reason. */
export interface Refused {
  readonly global: number
  readonly perIp: number
}

/** The counting behind the caps, apart from any socket. */
export class Limiter {
  total = 0
  readonly perIp = new Map<string, number>()
  private refused = { global: 0, perIp: 0 }
  private logged = Number.NEGATIVE_INFINITY

  constructor(readonly limits: ConnLimits) {}

  /** Takes a slot for a connection from key, or says which cap it is over. */
  admit(key: string): Reason | undefined {
    if (this.limits.global > 0 && this.total >= this.limits.global) return "global"
    if (key !== "" && this.limits.perIp > 0 && (this.perIp.get(key) ?? 0) >= this.limits.perIp) return "per-ip"
    this.total++
    if (key !== "") this.perIp.set(key, (this.perIp.get(key) ?? 0) + 1)
    return undefined
  }

  release(key: string): void {
    this.total--
    if (key !== "") {
      const n = (this.perIp.get(key) ?? 0) - 1
      if (n <= 0) this.perIp.delete(key)
      else this.perIp.set(key, n)
    }
  }

  /** Counts a refusal; at most once a minute, returns the counts to log. A flood must not fill the log. */
  noteRefused(reason: Reason, now: number = Date.now()): Refused | undefined {
    if (reason === "global") this.refused.global++
    else this.refused.perIp++
    if (now - this.logged < 60_000) return undefined
    const counts = this.refused
    this.refused = { global: 0, perIp: 0 }
    this.logged = now
    return counts
  }
}

/** What the caps need of a connection: a node:net Socket has it all. */
export interface Conn {
  readonly remoteAddress?: string | undefined
  end(data: string): unknown
  destroy(): unknown
  setTimeout(ms: number, onTimeout: () => void): unknown
  on(event: "error", listener: (err: Error) => void): unknown
  once(event: "close", listener: () => void): unknown
}

/**
 * The listener side of the caps: admits conn and hands it to accept, or answers it with a 503 and
 * closes it. Closing an admitted connection, however many times, frees its one slot.
 */
export const handle = <C extends Conn>(
  limiter: Limiter,
  conn: C,
  accept: (conn: C) => void,
  onRefused: (counts: Refused) => void = () => {}
): void => {
  const key = connKey(conn.remoteAddress)
  const reason = limiter.admit(key)
  if (reason !== undefined) {
    conn.on("error", () => {}) // best effort: it is refused and closed either way
    conn.setTimeout(100, () => conn.destroy())
    conn.end(BUSY_RESPONSE)
    const counts = limiter.noteRefused(reason)
    if (counts !== undefined) onRefused(counts)
    return
  }
  let released = false
  conn.once("close", () => {
    if (released) return
    released = true
    limiter.release(key)
  })
  accept(conn)
}

/**
 * Applies caps to a listener: each connection it accepts is counted and handed to accept (for an
 * HTTP server, `(socket) => httpServer.emit("connection", socket)`); one over a cap gets a 503 and
 * is closed at once, and no handler runs for it. With no caps every connection is handed on. Refusals
 * are logged as `gateway.connections-refused`, at most once a minute. Returns the limiter, or
 * undefined with no caps.
 */
export const limitConnections = Effect.fn("netlimit.limitConnections")(function* (
  listener: net.Server,
  limits: ConnLimits,
  accept: (socket: net.Socket) => void
) {
  if (limits.global <= 0 && limits.perIp <= 0) {
    listener.on("connection", accept)
    return undefined
  }
  const context = yield* Effect.context<never>()
  const log = (counts: Refused) =>
    Effect.runForkWith(context)(
      Effect.logWarning("Refused connections over a limit.").pipe(
        Effect.annotateLogs({
          event: "gateway.connections-refused",
          over_global: counts.global,
          over_per_ip: counts.perIp
        })
      )
    )
  const limiter = new Limiter(limits)
  listener.on("connection", (socket: net.Socket) => handle(limiter, socket, accept, log))
  return limiter
})
