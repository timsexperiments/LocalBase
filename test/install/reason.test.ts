// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Why an install failed, as a real download against a fake source gives it. */
import { describe, expect, test } from "bun:test"
import { Effect, Exit, Fiber } from "effect"
import { InstallFailed } from "../../src/install/byid.ts"
import { downloadError, type Options } from "../../src/install/install.ts"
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
import { run, setEnv } from "../effects.ts"
import { freePort } from "../fixture.ts"
import { type Answer, artifactOf, BODY, type Bytes, chunked, HALF, newInstall, rawServer, specOf } from "./helpers.ts"

const failingWriter = (code: string): Options => ({
  wrapWriter: () => () => {
    throw Object.assign(new Error(`write m: ${code}`), { code })
  }
})

/** Answers only once the request is cancelled. */
const hang: Answer = (request) =>
  new Promise((done) => request.signal.addEventListener("abort", () => done(new Response(null))))

const impatientClient: Options = {
  fetch: (input, init) =>
    fetch(input, {
      ...init,
      signal: AbortSignal.any([...(init?.signal ? [init.signal] : []), AbortSignal.timeout(30)])
    })
}

test.each<[string, string, Answer, Options]>([
  ...(
    [
      [401, REASON_GATED],
      [403, REASON_GATED],
      [404, REASON_NOT_FOUND],
      [410, REASON_NOT_FOUND],
      [429, REASON_NETWORK],
      [500, REASON_NETWORK],
      [504, REASON_TIMEOUT],
      [418, REASON_UNKNOWN]
    ] as const
  ).map(([status, want]): [string, string, Answer, Options] => [
    ...([`${status}`, want, () => new Response(null, { status }), {}] as const)
  ]),
  ["a body that ends early", REASON_NETWORK, (_, data) => chunked(data.slice(0, 4)), {}],
  ["a page answered with 200", REASON_CHECKSUM_MISMATCH, () => new Response("<html>"), {}],
  ["the wrong bytes", REASON_CHECKSUM_MISMATCH, () => new Response(new Uint8Array(BODY.length)), {}],
  ["too many bytes", REASON_CHECKSUM_MISMATCH, () => chunked(new Uint8Array([...BODY, 120])), {}],
  ["too little space", REASON_DISK_FULL, () => undefined, { available: () => Effect.succeed(1) }],
  ["a disk that fills", REASON_DISK_FULL, () => undefined, failingWriter("ENOSPC")],
  ["a quota that runs out", REASON_DISK_FULL, () => undefined, failingWriter("EDQUOT")],
  ["another write error", REASON_UNKNOWN, () => undefined, failingWriter("EIO")],
  ["the client's own timeout", REASON_TIMEOUT, hang, impatientClient]
])("%s is %s", async (_, want, answer, options) => {
  const f = newInstall()
  f.answer = answer
  expect(reason(await f.install(options))).toBe(want)
})

test("a connection that breaks or is refused is a network failure", async () => {
  const breaks = await rawServer((socket) => {
    socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${BODY.length}\r\n\r\npart`)
    setTimeout(() => socket.destroy(), 20)
  })
  for (const url of [breaks, `http://127.0.0.1:${await freePort()}`]) {
    const f = newInstall()
    f.spec = specOf(url, artifactOf("m.bin", BODY))
    expect(reason(await f.install())).toBe(REASON_NETWORK)
  }
})

describe("an install that is ended", () => {
  test("by its deadline says so, in its last event too", async () => {
    const f = newInstall()
    f.answer = hang
    const failed = await f.install({ timeoutMs: 50 })
    expect([reason(failed), failed?.message]).toEqual([REASON_TIMEOUT, "the install passed its deadline"])
    const last = f.events.at(-1)
    expect([last?.kind, last?.phase, reason(last?.err)]).toEqual(["failed", "downloading", REASON_TIMEOUT])
  })

  test("by cancelling it says so, in its last event too", async () => {
    const f = newInstall()
    f.answer = hang
    const installing = Effect.runFork(f.effect())
    await Bun.sleep(50)
    await run(Fiber.interrupt(installing))
    const exit = await run(Fiber.await(installing))
    expect(Exit.isFailure(exit) && reasonOfCause(exit.cause)).toBe(REASON_INTERRUPTED)
    expect([f.events.at(-1)?.kind, reason(f.events.at(-1)?.err)]).toEqual(["failed", REASON_INTERRUPTED])
  })
})

test("an error keeps its reason however it is worded", () => {
  const refused = new HTTPStatusError({ code: 403, status: "Forbidden" })
  const gated = downloadError("https://huggingface.co/google/gemma-x/m", "", refused)
  expect(gated).toBeInstanceOf(MessageError)
  expect(gated.message).toContain("This model is gated on Hugging Face")
  expect([gated, new InstallFailed({ error: refused }), undefined, new Error("something else")].map(reason)).toEqual([
    ...[REASON_GATED, REASON_GATED, "", REASON_UNKNOWN]
  ])
})

test("a download that stalls is a timeout, and the next install goes on from what arrived", async () => {
  setEnv({ LOCALBASE_DOWNLOAD_IDLE_TIMEOUT_MS: "150" })
  const text = (part: Bytes) => new TextDecoder().decode(part)
  let stalls = true
  const url = await rawServer((socket) => {
    if (stalls) socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${BODY.length}\r\n\r\n${text(BODY.slice(0, HALF))}`)
    else {
      const range = `bytes ${HALF}-${BODY.length - 1}/${BODY.length}`
      const headers = `Content-Range: ${range}\r\nContent-Length: ${HALF}\r\n\r\n`
      socket.end(`HTTP/1.1 206 Partial Content\r\n${headers}${text(BODY.slice(HALF))}`)
    }
  })
  const f = newInstall()
  f.spec = specOf(url, artifactOf("m.bin", BODY))
  const began = Date.now()
  expect(reason(await f.install())).toBe(REASON_TIMEOUT)
  expect(Date.now() - began).toBeLessThan(10_000)
  expect(f.read("m.bin.partial")).toEqual(BODY.slice(0, HALF))
  stalls = false
  expect(await f.install()).toBeUndefined()
  expect(f.read("m.bin")).toEqual(BODY)
})
