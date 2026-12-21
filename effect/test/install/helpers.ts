// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Shared by the install tests: a fake artifact server, specs, temporary directories, running installs. */
import { afterAll } from "bun:test"
import { ConfigProvider, Effect, Result } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadLayers } from "../../src/catalog/catalog.ts"
import type { Artifact, SpecFields } from "../../src/catalog/spec.ts"
import { type Event, model, type Options } from "../../src/install/install.ts"

const dirs: Array<string> = []
const cleanups: Array<() => void> = []

afterAll(() => {
  for (const c of cleanups.splice(0)) c()
  for (const d of dirs.splice(0)) {
    Bun.spawnSync(["chmod", "-R", "u+rwx", d])
    fs.rmSync(d, { recursive: true, force: true })
  }
})

/** A fresh directory, removed after the test file (t.TempDir). */
export const tempDir = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-install-")))
  dirs.push(d)
  return d
}

/** The environment installs run with: nothing from the real one. */
export const env: Record<string, string> = {}

export const provided = <A, E>(e: Effect.Effect<A, E>) =>
  e.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ...env } }))))

/** Runs an effect with {@link env}: its success, or its failure as a value. */
export const result = <A, E>(e: Effect.Effect<A, E>): Promise<Result.Result<A, E>> =>
  Effect.runPromise(Effect.result(provided(e)))

/** The failure of an effect, or undefined when it succeeded. */
export const failure = async <A, E>(e: Effect.Effect<A, E>): Promise<E | undefined> => {
  const r = await result(e)
  return Result.isFailure(r) ? r.failure : undefined
}

export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export const sha256Hex = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex")

export const artifactOf = (name: string, data: Uint8Array): Artifact => ({
  sourcePath: name,
  filename: name,
  expectedSizeBytes: data.length,
  sha256: sha256Hex(data),
  role: "primary"
})

const base = Effect.runSync(loadLayers("")).models[0]!

export const specWith = (url: string, ...artifacts: Array<Artifact>): SpecFields => ({
  ...base,
  modelId: "char-model",
  kind: "stt",
  source: url + "/org/repo",
  repositoryRevision: "abc",
  artifacts
})

export const plenty = () => Effect.succeed(2 ** 40)

/** Model into dir with the private opt-in and plenty of space, as Go's installTo. */
export const installTo = (dir: string, s: SpecFields, report?: (e: Event) => void, o: Options = {}) =>
  failure(model(s, dir, { available: plenty, allowPrivate: true, ...(report ? { report } : {}), ...o }))

export const modelBytes = new TextEncoder().encode("model bytes ".repeat(1000))

export const text = (b: Uint8Array) => new TextDecoder().decode(b)

export const readOr = (path: string): string | undefined => {
  try {
    return fs.readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

export const exists = (path: string) => {
  try {
    fs.lstatSync(path)
    return true
  } catch {
    return false
  }
}

/**
 * The answer http.ServeContent gives: the whole file, or with `Range: bytes=N-` the rest from N as a
 * 206 with its Content-Range.
 */
export const serveContent = (req: Request, data: Uint8Array): Response => {
  const range = req.headers.get("range")
  const m = range === null ? null : /^bytes=(\d+)-$/.exec(range)
  if (m !== null) {
    const start = Number(m[1])
    if (start < data.length) {
      return new Response(data.slice(start), {
        status: 206,
        headers: { "Content-Range": `bytes ${start}-${data.length - 1}/${data.length}` }
      })
    }
  }
  return new Response(data)
}

/**
 * A body sent chunked, with no Content-Length, so a short one ends cleanly. It ends after a pause, so
 * the server can't count it before sending the headers.
 */
export const chunked = (data: Uint8Array, init: ResponseInit = {}) =>
  new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(data)
        setTimeout(() => {
          try {
            c.close()
          } catch {
            // the client went away first
          }
        }, 10)
      }
    }),
    init
  )

export interface ArtifactServer {
  readonly url: string
  readonly files: Map<string, Uint8Array>
  readonly ranges: Array<string>
  readonly auth: Array<string>
  handle: ((req: Request, data: Uint8Array) => Response | Promise<Response> | undefined) | undefined
  requests(): number
}

/** A server of files by base name, recording each request's Range and Authorization. */
export const artifactServer = (files: Record<string, Uint8Array>): ArtifactServer => {
  const s: ArtifactServer = {
    url: "",
    files: new Map(Object.entries(files)),
    ranges: [],
    auth: [],
    handle: undefined,
    requests: () => s.ranges.length
  }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      s.ranges.push(req.headers.get("range") ?? "")
      s.auth.push(req.headers.get("authorization") ?? "")
      const name = new URL(req.url).pathname.split("/").pop() ?? ""
      const data = s.files.get(name)
      if (data === undefined) return new Response(null, { status: 404 })
      const answered = s.handle !== undefined ? await s.handle(req, data) : undefined
      return answered ?? serveContent(req, data)
    }
  })
  cleanups.push(() => void server.stop(true))
  return Object.assign(s, { url: `http://127.0.0.1:${server.port}` })
}

/** A raw TCP server that writes what answer writes, for answers HTTP servers won't send. */
export const rawServer = (answer: (socket: net.Socket) => void): Promise<string> =>
  new Promise((resolve) => {
    const server = net.createServer((socket) => {
      socket.once("data", () => answer(socket))
      socket.on("error", () => {})
    })
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      resolve(`http://127.0.0.1:${typeof addr === "object" && addr !== null ? addr.port : 0}`)
    })
    cleanups.push(() => server.close())
  })
