// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/install: reason_test.go (each reason through a real download against a fake server) and stall_test.go. */
import { describe, expect, test } from "bun:test"
import { Duration, Effect, Exit, Fiber } from "effect"
import * as fs from "node:fs"
import * as net from "node:net"
import { join } from "node:path"
import * as idle from "../../src/idle/idle.ts"
import { download, downloadError, type Event, model, type Options } from "../../src/install/install.ts"
import {
  HTTPStatusError,
  MessageError,
  reason,
  REASON_CHECKSUM_MISMATCH,
  REASON_DISK_FULL,
  REASON_GATED,
  REASON_INTERRUPTED,
  REASON_NETWORK,
  REASON_NOT_FOUND,
  REASON_TIMEOUT,
  REASON_UNKNOWN,
  reasonOfCause
} from "../../src/install/reason.ts"
import { artifactOf, chunked, failure, plenty, provided, rawServer, specWith, tempDir } from "./helpers.ts"

const testBody = new TextEncoder().encode("the model's bytes, all of them")

const specFor = (url: string) => ({ ...specWith(url, artifactOf("m.bin", testBody)), modelId: "reason-test" })

const failingWriter = (code: string) => () => () => {
  throw Object.assign(new Error(`write m: ${code}`), { code })
}

/** Waits until the request is cancelled, or 5 s. */
const hang = (req: Request) =>
  new Promise<Response>((resolve) => {
    const t = setTimeout(() => resolve(new Response(testBody)), 5000)
    req.signal.addEventListener("abort", () => {
      clearTimeout(t)
      resolve(new Response(null))
    })
  })

const serve = (handler: (req: Request) => Response | Promise<Response>) =>
  Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler })

describe("TestInstallFailureReasons", () => {
  const status = (code: number) => () => new Response(null, { status: code })
  const ok = () => new Response(testBody)
  const cases: Array<{
    name: string
    handler?: (req: Request) => Response | Promise<Response>
    raw?: (socket: net.Socket) => void
    opts?: Options
    timeoutMs?: number
    want: string
  }> = [
    { name: "401", handler: status(401), want: REASON_GATED },
    { name: "403", handler: status(403), want: REASON_GATED },
    { name: "404", handler: status(404), want: REASON_NOT_FOUND },
    { name: "410", handler: status(410), want: REASON_NOT_FOUND },
    { name: "500", handler: status(500), want: REASON_NETWORK },
    { name: "503", handler: status(503), want: REASON_NETWORK },
    { name: "429", handler: status(429), want: REASON_NETWORK },
    { name: "504", handler: status(504), want: REASON_TIMEOUT },
    { name: "418 is not a known cause", handler: status(418), want: REASON_UNKNOWN },
    {
      name: "cut off mid-body",
      want: REASON_NETWORK,
      raw: (socket) => {
        socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${testBody.length}\r\n\r\n`)
        socket.write(testBody.slice(0, 4))
        setTimeout(() => socket.destroy(), 20)
      }
    },
    { name: "ended early with no length", want: REASON_NETWORK, handler: () => chunked(testBody.slice(0, 4)) },
    {
      name: "an HTML page with status 200",
      want: REASON_CHECKSUM_MISMATCH,
      handler: () => new Response("<html></html>".slice(0, 11))
    },
    {
      name: "right size, wrong bytes",
      want: REASON_CHECKSUM_MISMATCH,
      handler: () => new Response(new Uint8Array(testBody.length))
    },
    {
      name: "too many bytes",
      want: REASON_CHECKSUM_MISMATCH,
      handler: () => chunked(new Uint8Array([...testBody, 120]))
    },
    {
      name: "not enough free space before starting",
      handler: ok,
      want: REASON_DISK_FULL,
      opts: { available: () => Effect.succeed(1) }
    },
    {
      name: "the disk fills while writing",
      handler: ok,
      want: REASON_DISK_FULL,
      opts: { wrapWriter: failingWriter("ENOSPC") }
    },
    {
      name: "a quota runs out while writing",
      handler: ok,
      want: REASON_DISK_FULL,
      opts: { wrapWriter: failingWriter("EDQUOT") }
    },
    {
      name: "another write error is not a full disk",
      handler: ok,
      want: REASON_UNKNOWN,
      opts: { wrapWriter: failingWriter("EIO") }
    },
    { name: "deadline passed", want: REASON_TIMEOUT, timeoutMs: 30, handler: hang },
    { name: "deadline passed (the option)", want: REASON_TIMEOUT, opts: { timeoutMs: 30 }, handler: hang },
    {
      name: "the client's own timeout",
      want: REASON_TIMEOUT,
      handler: hang,
      opts: {
        fetch: (input, init) =>
          fetch(input, {
            ...init,
            signal: AbortSignal.any([...(init?.signal ? [init.signal] : []), AbortSignal.timeout(30)])
          })
      }
    }
  ]
  for (const c of cases) {
    test(c.name, async () => {
      let url: string
      let stop = () => {}
      if (c.raw !== undefined) url = await rawServer(c.raw)
      else {
        const srv = serve(c.handler ?? (() => new Response(testBody)))
        url = `http://127.0.0.1:${srv.port}`
        stop = () => void srv.stop(true)
      }
      try {
        let install: Effect.Effect<string, unknown> = model(specFor(url), join(tempDir(), "models"), {
          allowPrivate: true,
          available: plenty,
          ...c.opts
        })
        if (c.timeoutMs !== undefined) install = install.pipe(Effect.timeout(Duration.millis(c.timeoutMs)))
        const err = await failure(install)
        expect(err).toBeDefined()
        expect([c.name, reason(err)]).toEqual([c.name, c.want])
      } finally {
        stop()
      }
    })
  }

  test("cancelled", async () => {
    const srv = serve(hang)
    try {
      const events: Array<Event> = []
      const exit = await Effect.runPromise(
        provided(
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(
              model(specFor(`http://127.0.0.1:${srv.port}`), join(tempDir(), "models"), {
                allowPrivate: true,
                available: plenty,
                report: (e) => events.push(e)
              })
            )
            yield* Effect.sleep(Duration.millis(50))
            yield* Fiber.interrupt(fiber)
            return yield* Fiber.await(fiber)
          })
        )
      )
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(reasonOfCause(exit.cause)).toBe(REASON_INTERRUPTED)
      const last = events.pop()
      expect(last?.kind).toBe("failed")
      expect(reason(last?.err)).toBe(REASON_INTERRUPTED)
    } finally {
      void srv.stop(true)
    }
  })

  // A deadline is Go's context.DeadlineExceeded in the failed event too, not only in what comes back.
  test("deadline passed, as the failed event says", async () => {
    const srv = serve(hang)
    try {
      const events: Array<Event> = []
      const err = await failure(
        model(specFor(`http://127.0.0.1:${srv.port}`), join(tempDir(), "models"), {
          allowPrivate: true,
          available: plenty,
          report: (e) => events.push(e),
          timeoutMs: 50
        })
      )
      expect(reason(err)).toBe(REASON_TIMEOUT)
      expect(err instanceof Error ? err.message : String(err)).toBe("context deadline exceeded")
      const last = events.pop()
      expect(last?.kind).toBe("failed")
      expect(last?.phase).toBe("downloading")
      expect(reason(last?.err)).toBe(REASON_TIMEOUT)
    } finally {
      void srv.stop(true)
    }
  })
})

// A connection that is refused: nothing is listening.
test("TestInstallReasonRefused", async () => {
  const port = await new Promise<number>((resolve) => {
    const ln = net.createServer().listen(0, "127.0.0.1", () => {
      const addr = ln.address()
      ln.close(() => resolve(typeof addr === "object" && addr !== null ? addr.port : 0))
    })
  })
  const err = await failure(
    model(specFor(`http://127.0.0.1:${port}`), join(tempDir(), "m"), { allowPrivate: true, available: plenty })
  )
  expect(reason(err)).toBe(REASON_NETWORK)
})

// The name-gated sentence hides its cause from the text, not from the reason.
test("TestInstallReasonThroughGatedMessage", () => {
  const err = downloadError(
    "https://huggingface.co/google/gemma-x/m",
    "",
    new HTTPStatusError({ code: 403, status: "Forbidden" })
  )
  expect(reason(err)).toBe(REASON_GATED)
  expect(err).toBeInstanceOf(MessageError)
  expect(err.message).toContain("This model is gated on Hugging Face")
})

test("TestReasonEdges", () => {
  expect(reason(undefined)).toBe("")
  expect(reason(new Error("something else"))).toBe(REASON_UNKNOWN)
  // The sentences existing callers read did not change.
  expect(new HTTPStatusError({ code: 404, status: "Not Found" }).message).toBe("HTTP 404 Not Found")
})

// A server that stays connected and stops sending. The install ends with a retryable reason, keeps
// what arrived, and the next attempt resumes from there (stall_test.go).
test("TestStalledDownloadFailsAndResumes", async () => {
  const data = new TextEncoder().encode("x".repeat(2048))
  const half = data.length / 2
  let stall = true
  const sockets: Array<net.Socket> = []
  const url = await rawServer((socket) => {
    if (!stall) {
      socket.end(
        `HTTP/1.1 206 Partial Content\r\nContent-Range: bytes ${half}-${data.length - 1}/${data.length}\r\nContent-Length: ${half}\r\n\r\n` +
          "x".repeat(half)
      )
      return
    }
    sockets.push(socket)
    socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${data.length}\r\n\r\n` + "x".repeat(half))
  })
  const partial = join(tempDir(), "model.partial")
  const fetch150 = idle.idleFetch(fetch, 150)
  const started = Date.now()
  const err = await failure(download(url, partial, data.length, "", fetch150, undefined, () => {}))
  expect(Date.now() - started).toBeLessThan(10_000)
  expect(reason(err)).toBe(REASON_TIMEOUT)
  expect(fs.statSync(partial).size).toBe(half)
  for (const s of sockets) s.destroy()

  stall = false
  expect(await failure(download(url, partial, data.length, "", fetch150, undefined, () => {}))).toBeUndefined()
  expect(fs.readFileSync(partial, "utf8")).toBe("x".repeat(data.length))
})
