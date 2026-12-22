// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { heapStats } from "bun:jsc"
import type { Supervisor } from "effect"
import { readdirSync } from "node:fs"

export const LAB_DEBUG_ENV = "LOCALBASE_LAB_DEBUG_ADDR"

/** Open descriptors, or -1 where they can't be read. */
const openFiles = (): number => {
  try {
    return readdirSync("/dev/fd").length
  } catch {
    return -1
  }
}

let fibers = 0

/** Counts the fibers it sees from their start to their end: the lab's goroutines. */
export const liveFibers: Supervisor.Supervisor = {
  onStart: () => {
    fibers++
  },
  onEnd: () => {
    fibers--
  },
  onBlock: () => {},
  onUnblock: () => {}
}

/** /debug/stats. */
export const labStats = (): Record<string, number> => {
  const heap = heapStats()
  return {
    goroutines: fibers,
    fds: openFiles(),
    threads: 0,
    heapInuse: heap.heapCapacity,
    heapAlloc: heap.heapSize,
    heapObjects: heap.objectCount,
    sys: process.memoryUsage().rss,
    numGC: 0
  }
}

/** "host:port", or ":port" for every interface. */
const splitAddr = (addr: string): { hostname: string; port: number } | undefined => {
  const i = addr.lastIndexOf(":")
  if (i < 0) return undefined
  const port = Number(addr.slice(i + 1))
  if (!Number.isInteger(port) || port < 0 || port > 65535) return undefined
  const host = addr.slice(0, i).replace(/^\[(.*)\]$/, "$1")
  return { hostname: host === "" ? "0.0.0.0" : host, port }
}

/** Loopback hosts: 127.0.0.0/8, ::1 and localhost. */
const isLoopback = (host: string): boolean =>
  host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)

/** A running listener: its port (for a test that asked for 0) and its stop. */
export interface LabDebug {
  readonly port: number
  readonly stop: () => void
}

/** A listener that can't start says so on stderr, and the command carries on. */
export const startLabDebug = (
  addr: string | undefined,
  release: boolean,
  warn: (line: string) => void = (line) => process.stderr.write(line + "\n")
): LabDebug | undefined => {
  if (release || addr === undefined || addr === "") return undefined
  const at = splitAddr(addr)
  if (at === undefined) {
    warn(`lab debug listener: listen tcp: address ${addr}: missing port in address`)
    return undefined
  }
  if (!isLoopback(at.hostname)) {
    warn(`lab debug listener: address ${addr}: only a loopback address is allowed, such as 127.0.0.1:${at.port}`)
    return undefined
  }
  try {
    const server = Bun.serve({
      hostname: at.hostname,
      port: at.port,
      fetch: (req) => {
        const path = new URL(req.url).pathname
        if (path === "/debug/stats") return Response.json(labStats())
        if (path === "/debug/free") {
          Bun.gc(true)
          return new Response(null, { status: 200 })
        }
        return new Response("404 page not found\n", { status: 404 })
      }
    })
    server.unref()
    return { port: server.port ?? at.port, stop: () => void server.stop(true) }
  } catch (e) {
    warn(`lab debug listener: ${e instanceof Error ? e.message : String(e)}`)
    return undefined
  }
}
