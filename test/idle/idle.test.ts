// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A download is given up when the server falls silent, not when it's slow. */
import { afterEach, expect, test } from "bun:test"
import { ConfigProvider, Effect } from "effect"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import { idleFetch, IdleTimeoutError, isStall, timeout } from "../../src/idle/idle.ts"
import { cleanupStack } from "../fixture.ts"

const undo = cleanupStack()
afterEach(undo.run)

/** What arrived of a download, and how it failed; node:http flushes each write as it's made. */
const download = async (
  handler: http.RequestListener,
  { limit = 100, signal, pause = 0 }: { limit?: number; signal?: AbortSignal; pause?: number } = {}
) => {
  const server = http.createServer(handler)
  undo.add(() => {
    server.closeAllConnections()
    server.close()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  let got = ""
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
    const res = await idleFetch(fetch, limit)(url, signal === undefined ? {} : { signal })
    for await (const chunk of res.body ?? []) {
      got += new TextDecoder().decode(chunk)
      await Bun.sleep(pause)
    }
    return { got, err: undefined }
  } catch (err) {
    return { got, err }
  }
}

test.each<[string, http.RequestListener, string]>([
  ["after some bytes", (_, res) => void res.write("partial"), "partial"],
  ["before it answers", () => {}, ""]
])("a server that falls silent %s is given up on", async (_, handler, arrived) => {
  const { got, err } = await download(handler)
  expect(got).toBe(arrived)
  expect([err instanceof IdleTimeoutError, isStall(err)]).toEqual([true, true])
  expect((err as Error).message).toBe("the server sent nothing for 100ms")
})

test("a server that keeps sending may take as long as it likes", async () => {
  const slowly: http.RequestListener = async (_, res) => {
    for (let i = 0; i < 6; i++) {
      res.write("x")
      await Bun.sleep(50)
    }
    res.end()
  }
  expect(await download(slowly, { limit: 150 })).toEqual({ got: "xxxxxx", err: undefined })
})

test("time spent on what arrived isn't silence", async () => {
  expect(await download((_, res) => void res.end("abcdef"), { pause: 300 })).toEqual({ got: "abcdef", err: undefined })
})

test("a cancel stays a cancel", async () => {
  const { err } = await download((_, res) => res.flushHeaders(), { limit: 60_000, signal: AbortSignal.timeout(50) })
  expect([(err as Error).name, isStall(err)]).toEqual(["TimeoutError", false])
})

test.each<[Record<string, string>, number]>([
  [{}, 60_000],
  [{ LOCALBASE_DOWNLOAD_IDLE_TIMEOUT_MS: "250" }, 250]
])("with %p the limit is %d ms", async (env, want) => {
  const layer = ConfigProvider.layer(ConfigProvider.fromEnv({ env }))
  expect(await Effect.runPromise(timeout.pipe(Effect.provide(layer)))).toBe(want)
})
