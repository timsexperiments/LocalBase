// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A model hub on loopback: a search page, and downloads that never finish or are refused. */

const MIB = 2 ** 20
const REVISION = "0123456789abcdef0123456789abcdef01234567"

const repository = (id: string, more: object = {}) => ({
  id,
  sha: REVISION,
  downloads: 48_213,
  likes: 91,
  pipeline_tag: "text-generation",
  library_name: "gguf",
  gated: false,
  tags: ["gguf", "text-generation", "license:apache-2.0"],
  ...more
})

const REPOSITORIES = [
  repository("example-lab/harbor-8b-instruct-with-a-rather-long-name-gguf"),
  repository("example-lab/lantern-3b-gguf", { downloads: 9_120, gated: "manual" })
]

const files = [
  { rfilename: "model-Q4_K_M.gguf", size: 4_900_000_000, lfs: { sha256: "a".repeat(64), size: 4_900_000_000 } },
  { rfilename: "model-Q8_0.gguf", size: 8_700_000_000, lfs: { sha256: "b".repeat(64), size: 8_700_000_000 } }
]

/** Sends the first part of a file and then a little at a time. */
const slowly = (size: number) => {
  let timer: Timer
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(Math.min(64 * MIB, Math.floor(size / 3))))
      timer = setInterval(() => controller.enqueue(new Uint8Array(1024)), 250)
    },
    cancel: () => clearInterval(timer)
  })
}

/**
 * Catalog models come from the real hub, which the gateway reaches through this proxy: it leaves each
 * connection waiting, or closes it.
 */
export const startHub = (port: number, proxyPort: number) => {
  const hub = {
    refusesDownloads: false,
    env: { HF_ENDPOINT: `http://127.0.0.1:${port}`, HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` },
    stop: () => {
      server.stop(true)
      proxy.stop(true)
    }
  }
  const proxy = Bun.listen({
    hostname: "127.0.0.1",
    port: proxyPort,
    socket: {
      open: (socket) => {
        if (hub.refusesDownloads) socket.end()
      },
      data: () => undefined
    }
  })
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch: (request) => {
      const { pathname, searchParams } = new URL(request.url)
      if (pathname === "/api/models") {
        return Response.json(searchParams.get("search") === "nothing" ? [] : REPOSITORIES)
      }
      const known = REPOSITORIES.find(({ id }) => pathname.startsWith(`/api/models/${id}`))
      if (known !== undefined) return Response.json({ ...known, siblings: files })
      const path = decodeURIComponent(/\/resolve\/[^/]+\/(.+)$/.exec(pathname)?.[1] ?? "")
      const size = files.find(({ rfilename }) => rfilename === path)?.size
      if (size === undefined) return new Response("not here", { status: 404 })
      return new Response(slowly(size), { headers: { "content-length": String(size), etag: '"one"' } })
    }
  })
  return hub
}
export type Hub = ReturnType<typeof startHub>
