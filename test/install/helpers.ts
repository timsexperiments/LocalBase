// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Installs of a catalog model from a source the test controls. */
import { Effect } from "effect"
import * as fs from "node:fs"
import * as net from "node:net"
import { join } from "node:path"
import { loadLayers } from "../../src/catalog/catalog.ts"
import type { Artifact, SpecFields } from "../../src/catalog/spec.ts"
import { type Event, model, type Options } from "../../src/install/install.ts"
import { failureOf, serveLocal, sha256 } from "../effects.ts"
import { afterTest, tempDir } from "../tempDirs.ts"

export type Bytes = Uint8Array<ArrayBuffer>

export const BODY: Bytes = new TextEncoder().encode("model bytes ".repeat(1000))
export const HALF = BODY.length / 2

export const artifactOf = (name: string, data: Bytes): Artifact => ({
  ...{ sourcePath: name, filename: name, expectedSizeBytes: data.length, sha256: sha256(data), role: "primary" }
})

const base = Effect.runSync(loadLayers("")).models[0]!

export const specOf = (url: string, ...artifacts: Array<Artifact>): SpecFields => ({
  ...base,
  ...{ modelId: "test-model", kind: "stt", source: `${url}/org/repo`, repositoryRevision: "abc", artifacts }
})

/** The file, or the rest of it as `Range: bytes=N-` asks. */
export const serveContent = (request: Request, data: Bytes): Response => {
  const start = Number(/^bytes=(\d+)-$/.exec(request.headers.get("range") ?? "")?.[1] ?? 0)
  if (start === 0 || start >= data.length) return new Response(data)
  const range = `bytes ${start}-${data.length - 1}/${data.length}`
  return new Response(data.slice(start), { status: 206, headers: { "Content-Range": range } })
}

/** A body with no Content-Length, so a short one ends cleanly. */
export const chunked = (data: Bytes, headers: Record<string, string> = {}) =>
  new Response(
    new ReadableStream({
      start: async (c) => {
        c.enqueue(data)
        await Bun.sleep(10) // or the server counts the body before it sends the headers
        c.close()
      }
    }),
    { headers }
  )

export type Answer = (request: Request, data: Bytes) => Response | Promise<Response> | undefined

/** One model directory and the source it installs from: `files` by name, unless `answer` answers. */
export const newInstall = (files: Record<string, Bytes> = { "m.bin": BODY }) => {
  const ranges: Array<string> = []
  const { url } = serveLocal(async (request) => {
    ranges.push(request.headers.get("range") ?? "")
    const data = f.files[new URL(request.url).pathname.split("/").pop()!]
    if (data === undefined) return new Response(null, { status: 404 })
    return (await f.answer?.(request, data)) ?? serveContent(request, data)
  })
  const dir = tempDir("lb-install-")
  const path = (name: string) => join(dir, name)
  const f = {
    ...{ url, files, ranges, dir, path, events: new Array<Event>() },
    spec: specOf(url, artifactOf("m.bin", BODY)),
    answer: undefined as Answer | undefined,
    write: (name: string, data: Bytes) => fs.writeFileSync(path(name), data, { mode: 0o600 }),
    /** The file's bytes, or undefined when there is no file. */
    read: (name: string) => (fs.existsSync(path(name)) ? new Uint8Array(fs.readFileSync(path(name))) : undefined),
    names: () => fs.readdirSync(dir).filter((name) => !name.startsWith(".")),
    /** Installs the model: its failure, or undefined. */
    install: (options: Options = {}) => failureOf(f.effect(options)),
    effect: (options: Options = {}) =>
      model(f.spec, dir, {
        ...{ available: () => Effect.succeed(2 ** 40), allowPrivate: true, report: (e: Event) => f.events.push(e) },
        ...options
      })
  }
  return f
}

/** A TCP server that writes what answer writes, for answers HTTP servers won't send. */
export const rawServer = (answer: (socket: net.Socket) => void): Promise<string> =>
  new Promise((listening) => {
    const sockets: Array<net.Socket> = []
    const server = net.createServer((socket) => {
      sockets.push(socket)
      socket.once("data", () => answer(socket))
      socket.on("error", () => {})
    })
    afterTest(() => {
      for (const socket of sockets) socket.destroy()
      server.close()
    })
    server.listen(0, "127.0.0.1", () => listening(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`))
  })
