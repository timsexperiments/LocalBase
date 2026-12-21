// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Shared by the acquire tests: directories, the environment, fake servers and GGUF bodies. */
import { afterAll, afterEach } from "bun:test"
import { ConfigProvider, Effect, Logger } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RefusedError } from "../../src/acquire/client.ts"
import { writeGGUF, type KV } from "../models/helpers.ts"

const dirs: Array<string> = []
const servers: Array<{ stop: (force?: boolean) => unknown }> = []
const saved = new Map<string, string | undefined>()

// Bun scopes hooks to the registering test file and caches imports across files.
export const setupAcquireTests = () => {
  afterEach(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    saved.clear()
    for (const s of servers.splice(0)) s.stop(true)
  })

  afterAll(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
  })

  // No test may reach a proxy, or the real Hugging Face.
  for (const n of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"])
    delete process.env[n]
  delete process.env["HF_ENDPOINT"]
  delete process.env["LOCALBASE_DOWNLOAD_CA_FILE"]
  delete process.env["LOCALBASE_DOWNLOAD_IDLE_TIMEOUT_MS"]
}

const currentEnv = (): Record<string, string> =>
  Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined))

/** A fresh directory, as t.TempDir gives. */
export const tempDir = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-acquire-")))
  dirs.push(d)
  return d
}

/** t.Setenv: set for this test, restored after it. */
export const setEnv = (name: string, value: string) => {
  if (!saved.has(name)) saved.set(name, process.env[name])
  process.env[name] = value
}

/** The environment as it is now: the default provider reads it once per process. */
export const withEnv = <A, E>(e: Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.provide(e, ConfigProvider.layer(ConfigProvider.fromEnv({ env: currentEnv() })))

/** Runs with no logger, as the Go tests pass a quiet one. */
export const quiet = <A, E>(e: Effect.Effect<A, E>): Effect.Effect<A, E> => Effect.provide(e, Logger.layer([]))

export const run = <A, E>(e: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(withEnv(e))

/** The failure of an effect, or an error when it succeeds. */
export const failure = async <A, E>(e: Effect.Effect<A, E>): Promise<E> => {
  const r = await Effect.runPromise(Effect.result(withEnv(e)))
  if (r._tag === "Success") throw new Error("it succeeded")
  return r.failure
}

/** The failure, or undefined on success. */
export const outcome = async <A, E>(e: Effect.Effect<A, E>): Promise<E | undefined> => {
  const r = await Effect.runPromise(Effect.result(withEnv(e)))
  return r._tag === "Success" ? undefined : r.failure
}

export const refusedCode = (err: unknown): string => (err instanceof RefusedError ? err.code : "")

export const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export const sum = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex")

/** A GGUF of size bytes for arch, as the Go tests' ggufBytes. */
export const ggufBytes = (arch: string, size: number): Uint8Array => {
  const p = join(tempDir(), "w.gguf")
  writeGGUF(p, { "general.architecture": arch, "general.file_type": 15, [`${arch}.context_length`]: 8192 }, size)
  return new Uint8Array(fs.readFileSync(p))
}

export const writeGguf = (path: string, kv: Readonly<Record<string, KV>>, size: number) => writeGGUF(path, kv, size)

/** testutil.Epoch: a fixed modification time for served test files. */
export const EPOCH = new Date(1_700_000_000 * 1000)
const EPOCH_HTTP = EPOCH.toUTCString()

/** http.ServeContent of body with modification time EPOCH: Range, If-Range and Last-Modified. */
export const serveRange = (req: Request, body: Uint8Array): Response => {
  const headers = new Headers({ "Last-Modified": EPOCH_HTTP, "Accept-Ranges": "bytes" })
  const range = req.headers.get("range")
  const ifRange = req.headers.get("if-range")
  const honour = range !== null && (ifRange === null || ifRange === EPOCH_HTTP)
  if (honour) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range)
    if (m !== null) {
      let start = m[1] === "" ? body.length - Number(m[2]) : Number(m[1])
      let end = m[1] === "" || m[2] === "" ? body.length - 1 : Math.min(Number(m[2]), body.length - 1)
      if (m[1] === "") start = Math.max(start, 0)
      if (start >= body.length) {
        headers.set("Content-Range", `bytes */${body.length}`)
        return new Response("", { status: 416, headers })
      }
      if (end < start) end = body.length - 1
      headers.set("Content-Range", `bytes ${start}-${end}/${body.length}`)
      headers.set("Content-Length", String(end - start + 1))
      return new Response(body.slice(start, end + 1), { status: 206, headers })
    }
  }
  headers.set("Content-Length", String(body.length))
  return new Response(body, { status: 200, headers })
}

/** A request a fake server saw: its path and headers. */
export interface Seen {
  readonly path: string
  readonly headers: Headers
}

/** Notes every request a fake server saw. */
export class Recorder {
  readonly seen: Array<Seen> = []
  note(req: Request) {
    this.seen.push({ path: new URL(req.url).pathname, headers: new Headers(req.headers) })
  }
  anyHeader(value: string): boolean {
    return this.seen.some((s) => [...s.headers.values()].some((v) => v.includes(value)))
  }
}

/** A server on a free loopback port, stopped after the test. */
export const serve = (
  handler: (req: Request) => Response | Promise<Response>
): { readonly url: string; readonly port: number } => {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler, idleTimeout: 30 })
  servers.push(s)
  return { url: `http://127.0.0.1:${s.port}`, port: s.port ?? 0 }
}

export const redirect = (location: string, status = 302) =>
  new Response(null, { status, headers: { Location: location } })

/** A server that sends data with no length, until the client goes away (Go's endless). */
export const endless = () =>
  serve((req) => {
    const chunk = new Uint8Array(64 << 10)
    let sent = 0
    const once = req.headers.get("range") === "bytes=0-0"
    return new Response(
      new ReadableStream({
        pull(c) {
          if (sent >= 64 << 20) {
            c.close()
            return
          }
          c.enqueue(chunk)
          sent += chunk.length
          if (once) c.close()
        }
      })
    )
  })

/** Writes a root's profile file as someone editing it by hand would. */
export const writeProfileFile = (root: string, body: string) => {
  const dir = join(root, "credentials")
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(join(dir, "auth-profiles.json"), body, { mode: 0o600 })
}

/** A node:http server, for a handler that must break its connection (Go's panic(http.ErrAbortHandler)). */
export const serveNode = async (handler: (req: http.IncomingMessage, res: http.ServerResponse) => void) => {
  const s = http.createServer(handler)
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r))
  servers.push({
    stop: () => {
      s.closeAllConnections()
      s.close()
    }
  })
  const addr = s.address()
  const port = typeof addr === "object" && addr !== null ? addr.port : 0
  return { url: `http://127.0.0.1:${port}`, port }
}
