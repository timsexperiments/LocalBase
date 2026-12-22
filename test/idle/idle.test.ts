// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterAll, expect, test } from "bun:test"
import { ConfigProvider, Effect } from "effect"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import { DEFAULT_TIMEOUT_MS, idleFetch, IdleTimeoutError, isStall, timeout } from "../../src/idle/idle.ts"

const servers: Array<http.Server> = []
afterAll(() => {
  for (const s of servers) s.close()
})

/** A node:http server, so each write is flushed as it is made. */
const serve = async (handler: http.RequestListener) => {
  const s = http.createServer(handler)
  servers.push(s)
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve))
  const { port } = s.address() as AddressInfo
  return `http://127.0.0.1:${port}/`
}

const get = (url: string, limitMs: number, init?: RequestInit) => idleFetch(fetch, limitMs)(url, init)

const wantStall = (err: unknown) => {
  expect(err).toBeInstanceOf(IdleTimeoutError)
  expect(isStall(err)).toBe(true)
}

/** Reads the body, keeping what arrived before an error. */
const readAll = async (res: Response) => {
  const reader = res.body!.getReader()
  let got = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return { got, err: undefined }
      got += new TextDecoder().decode(value)
    }
  } catch (err) {
    return { got, err }
  }
}

test("a stall after some bytes", async () => {
  const url = await serve((_req, res) => {
    res.flushHeaders()
    res.write("partial")
  })
  const res = await get(url, 100)
  const began = Date.now()
  const { got, err } = await readAll(res)
  wantStall(err)
  expect(got).toBe("partial")
  expect(Date.now() - began).toBeLessThan(3000)
})

test("a stall before the response", async () => {
  const url = await serve(() => {})
  const err = await get(url, 100).then(
    () => undefined,
    (e: unknown) => e
  )
  wantStall(err)
})

// A slow download that keeps sending is fine, however long it takes in all.
test("slow is not stalled", async () => {
  const url = await serve(async (_req, res) => {
    for (let i = 0; i < 6; i++) {
      res.write("x")
      await Bun.sleep(50)
    }
    res.end()
  })
  const { got, err } = await readAll(await get(url, 150))
  expect(err).toBeUndefined()
  expect(got).toBe("xxxxxx")
})

// Time spent handling what arrived is not silence.
test("time between reads does not count", async () => {
  const url = await serve((_req, res) => res.end("abcdef"))
  const res = await get(url, 100)
  const reader = res.body!.getReader()
  const first = await reader.read()
  expect(first.done).toBe(false)
  await Bun.sleep(300)
  let rest = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    rest += new TextDecoder().decode(value)
  }
  expect(new TextDecoder().decode(first.value) + rest).toBe("abcdef")
})

// A cancel stays a cancel, so an install reports it as interrupted.
test("a cancel is not a stall", async () => {
  const url = await serve((_req, res) => res.flushHeaders())
  const controller = new AbortController()
  const res = await get(url, 60_000, { signal: controller.signal })
  setTimeout(() => controller.abort(), 50)
  const { err } = await readAll(res)
  expect(err).toBeDefined()
  expect(isStall(err)).toBe(false)
  expect((err as Error).name).toBe("AbortError")
})

test.each([
  [undefined, DEFAULT_TIMEOUT_MS],
  ["250", 250],
  ["-5", DEFAULT_TIMEOUT_MS],
  ["0", DEFAULT_TIMEOUT_MS],
  ["1.5", DEFAULT_TIMEOUT_MS],
  ["nonsense", DEFAULT_TIMEOUT_MS]
])("the timeout setting %p is %p ms", async (raw, want) => {
  const env: Record<string, string> = raw === undefined ? {} : { LOCALBASE_DOWNLOAD_IDLE_TIMEOUT_MS: raw }
  const layer = ConfigProvider.layer(ConfigProvider.fromEnv({ env }))
  expect(await Effect.runPromise(timeout.pipe(Effect.provide(layer)))).toBe(want)
})

test("the message says how long the silence was", () => {
  expect(new IdleTimeoutError({ afterMs: 100 }).message).toBe("the server sent nothing for 100ms")
})
