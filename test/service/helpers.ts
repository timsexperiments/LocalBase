// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Shared by the service and instance tests: temporary directories, a test's environment, and a root
 * owned by a fake gateway at a chosen address.
 */
import { afterAll } from "bun:test"
import { ConfigProvider, Effect, Result } from "effect"
import * as fs from "node:fs"
import { networkInterfaces, tmpdir } from "node:os"
import { join } from "node:path"
import { type Root, init } from "../../src/root/root.ts"
import { gatewayPaths, ownerState } from "../../src/root/lock.ts"
import { tryLock, unlock } from "../../src/lease/lock.ts"

const dirs: Array<string> = []
const cleanups: Array<() => void> = []

afterAll(() => {
  for (const c of cleanups.splice(0)) c()
  for (const d of dirs.splice(0)) {
    Bun.spawnSync(["chmod", "-R", "u+rwx", d])
    fs.rmSync(d, { recursive: true, force: true })
  }
})

/** A fresh directory, resolved, removed after the test file. */
export const tempDir = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-service-")))
  dirs.push(d)
  return d
}

/** Runs fn after the test file. */
export const later = (fn: () => void) => cleanups.push(fn)

/**
 * The environment effects read. HOME, XDG_CONFIG_HOME, XDG_RUNTIME_DIR, XDG_CACHE_HOME and TMPDIR are
 * always temporary, so no test reaches the real default root, service definitions or coordination
 * directory.
 */
export const env: Record<string, string> = {}
export const resetEnv = (extra: Record<string, string> = {}) => {
  for (const k of Object.keys(env)) delete env[k]
  const home = tempDir()
  Object.assign(
    env,
    {
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_RUNTIME_DIR: tempDir(),
      XDG_CACHE_HOME: tempDir(),
      TMPDIR: tempDir()
    },
    extra
  )
}
resetEnv()

export const provided = <A, E>(e: Effect.Effect<A, E>) =>
  e.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ...env } }))))

export const result = <A, E>(e: Effect.Effect<A, E>): Promise<Result.Result<A, E>> =>
  Effect.runPromise(Effect.result(provided(e)))

export const ok = async <A, E>(e: Effect.Effect<A, E>): Promise<A> => {
  const r = await result(e)
  if (Result.isFailure(r)) throw new Error(`failed: ${String(r.failure)}`)
  return r.success
}

export const failure = async <A, E>(e: Effect.Effect<A, E>): Promise<E | undefined> => {
  const r = await result(e)
  return Result.isFailure(r) ? r.failure : undefined
}

/** A new root under a fresh directory. */
export const newRoot = (): Promise<Root> => ok(init(join(tempDir(), "root")))

/** Holds the gateway lock as a gateway at host:port would, until the test file is done. */
export const writeOwner = (r: Root, host: string, port: number) => {
  const { runtime, lock, record } = gatewayPaths(r.dir)
  fs.mkdirSync(runtime, { recursive: true, mode: 0o700 })
  if (!tryLock(lock)) throw new Error("the gateway lock is taken")
  later(() => unlock(lock))
  fs.writeFileSync(
    record,
    JSON.stringify({
      version: 2,
      instanceId: "the-instance",
      root: r.dir,
      rootHash: "the-root-hash",
      pid: process.pid,
      startedAt: "2026-11-10T00:00:00Z",
      host,
      port,
      instanceToken: "the-token"
    }),
    { mode: 0o600 }
  )
}

/**
 * A root whose gateway record names this test's live PID and a gateway listening at host (port 0: any),
 * served by handler.
 */
export const ownedRootAt = async (host: string, handler: (req: Request) => Response | Promise<Response>) => {
  const r = await newRoot()
  const server = Bun.serve({ port: 0, hostname: host, fetch: handler })
  later(() => void server.stop(true))
  writeOwner(r, host, server.port ?? 0)
  const st = ownerState(r)
  if (st.state !== "active" || st.owner === undefined) throw new Error(`the owner record: ${st.state} ${st.detail}`)
  return { root: r, owner: st.owner, port: server.port ?? 0 }
}

/** What a request asked for. */
export const describeRequest = (req: Request) =>
  `${new URL(req.url).pathname} token=${req.headers.get("x-localbase-instance-token") ?? ""}`

/**
 * Answers the identity check, /health and /health/ready as the gateway that owns the root in
 * {@link ownedRootAt} would.
 */
export const answerAsTheGateway = (req: Request): Response => {
  switch (new URL(req.url).pathname) {
    case "/_localbase/instance":
      if (req.headers.get("x-localbase-instance-token") !== "the-token") return new Response(null, { status: 401 })
      return Response.json({ instanceId: "the-instance", rootHash: "the-root-hash" })
    case "/health":
      return Response.json({ status: "ok" })
    case "/health/ready":
      return Response.json({ status: "ready" })
    default:
      return new Response(null, { status: 404 })
  }
}

/**
 * An address of this machine that isn't loopback, where a test can listen, or "" when there is none:
 * only such an address shows whether a request goes through a proxy that skips loopback.
 */
export const nonLoopbackIPv4 = (): string => {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== "IPv4" || a.internal || a.address.startsWith("169.254.")) continue
      try {
        const s = Bun.serve({ port: 0, hostname: a.address, fetch: () => new Response() })
        void s.stop(true)
        return a.address
      } catch {
        // can't listen here
      }
    }
  }
  return ""
}

/** A proxy that records the path of what it gets and forwards it. */
export const recordingProxy = () => {
  const seen: Array<string> = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const u = new URL(req.url)
      seen.push(u.pathname)
      try {
        const res = await fetch(req.url, { method: req.method, headers: req.headers, redirect: "manual" })
        return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers })
      } catch {
        return new Response(null, { status: 502 })
      }
    }
  })
  later(() => void server.stop(true))
  return { url: `http://127.0.0.1:${server.port}`, seen }
}
