// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What the import tests import from: fake sources, the requests for them, and GGUF bodies. */
import * as fs from "node:fs"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import { dirname, join } from "node:path"
import { profilesPath } from "../../src/acquire/profiles.ts"
import type { Request as ImportRequest } from "../../src/acquire/resolve.ts"
import { serveLocal } from "../effects.ts"
import { writeGGUF } from "../models/helpers.ts"
import { afterTest, tempDir } from "../tempDirs.ts"

/** A confirmed chat import from a local source; `over` changes what a case is about. */
export const from = (source: string, over: Partial<ImportRequest> = {}): ImportRequest => ({
  ...{ source, allowHttp: true, allowPrivate: true, confirmed: true, id: "x", task: "chat" },
  ...over
})

export const ggufBytes = (arch: string, size: number): Uint8Array<ArrayBuffer> => {
  const path = join(tempDir(), "w.gguf")
  writeGGUF(path, { "general.architecture": arch, "general.file_type": 15, [`${arch}.context_length`]: 8192 }, size)
  return new Uint8Array(fs.readFileSync(path))
}

/** When every served file was last modified. */
export const MODIFIED = new Date(1_700_000_000_000).toUTCString()

/** Answers with body, or the part a `bytes=start-end` range asks for. */
export const serveRange = (request: Request, body: Uint8Array<ArrayBuffer>): Response => {
  const headers = { "Last-Modified": MODIFIED, "Accept-Ranges": "bytes" }
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get("range") ?? "")
  if (range === null || ![null, MODIFIED].includes(request.headers.get("if-range")))
    return new Response(body, { headers })
  const start = Number(range[1])
  const end = range[2] === "" ? body.length : Math.min(Number(range[2]) + 1, body.length)
  const contentRange = `bytes ${start}-${end - 1}/${body.length}`
  return new Response(body.slice(start, end), { status: 206, headers: { ...headers, "Content-Range": contentRange } })
}

export type Answer = (request: Request, path: string) => Response

/** A local source that remembers the headers of each request. */
export const serve = (answer: Answer) => {
  const requests: Array<Headers> = []
  const server = serveLocal((request) => {
    requests.push(new Headers(request.headers))
    return answer(request, new URL(request.url).pathname)
  })
  const wasSent = (value: string) => requests.some((headers) => [...headers.values()].some((h) => h.includes(value)))
  return { ...server, requests, wasSent }
}

export const serveFile = (body: Uint8Array<ArrayBuffer>) => serve((request) => serveRange(request, body))

export const redirect = (location: string) => new Response(null, { status: 302, headers: { Location: location } })

/** A source that sends data with no length, until the client goes away or 64 MiB. */
export const endless = () =>
  serve((request) => {
    let chunks = request.headers.get("range") === "bytes=0-0" ? 1 : 1024
    const pull = (c: ReadableStreamDefaultController<Uint8Array>) => {
      c.enqueue(new Uint8Array(64 << 10))
      if (--chunks === 0) c.close()
    }
    return new Response(new ReadableStream({ pull }))
  })

/** A source on node:http, for an answer that must break its connection. */
export const serveNode = async (answer: http.RequestListener) => {
  const server = http.createServer(answer)
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening))
  afterTest(() => {
    server.closeAllConnections()
    server.close()
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** Writes a root's profile file as someone editing it by hand would. */
export const writeProfiles = (root: string, ...profiles: ReadonlyArray<object>) => {
  fs.mkdirSync(dirname(profilesPath(root)), { recursive: true, mode: 0o700 })
  fs.writeFileSync(profilesPath(root), JSON.stringify({ profiles }), { mode: 0o600 })
}
