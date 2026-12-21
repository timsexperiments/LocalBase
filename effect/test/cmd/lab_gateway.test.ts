// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase: shutdown_order_test.go, runtime_port_test.go, on a real `local-base serve` over the Go
// fake backends (lab.ts, Go's test/lab).
import { describe, expect, test } from "bun:test"
import * as net from "node:net"
import { openEnv } from "../../src/cmd/env.ts"
import { checkSelected } from "../../src/cmd/smoke.ts"
import { Effect } from "effect"
import { run } from "./harness.ts"
import { CHAT_SMALL, EMBEDDING, exerciseEveryModality, freeRun, start } from "./lab.ts"
import { sandbox } from "./harness.ts"

const box = sandbox()

const dial = (port: number): Promise<boolean> =>
  new Promise((done) => {
    const s = net.connect({ host: "127.0.0.1", port, timeout: 1000 })
    s.once("connect", () => {
      s.destroy()
      done(true)
    })
    s.once("error", () => done(false))
    s.once("timeout", () => {
      s.destroy()
      done(false)
    })
  })

describe("shutdown_order_test.go", () => {
  // A real gateway with a backend up for every modality, stopped: "LocalBase stopped." must be the last
  // word about them. The media runtimes used to stop after it, so a reader of the log, or a service
  // manager waiting on it, saw a stopped gateway with backends running.
  test("TestRuntimesStopBeforeGatewayStopped", async () => {
    const g = await start(box.path("lab"), { ctxSize: 8192 })
    try {
      await exerciseEveryModality(g)
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const e = yield* openEnv(g.root)
            yield* checkSelected(e, CHAT_SMALL, "chat", "responses")
            yield* checkSelected(e, EMBEDDING, "embeddings", null)
          })
        )
      )
    } finally {
      await g.stop()
    }
    const stopped = new Set<string>()
    let gatewayStopped = false
    const late: Array<unknown> = []
    for (const e of g.events()) {
      if (e["eventName"] === "gateway.stopped") gatewayStopped = true
      if (e["eventName"] === "runtime.stopped") {
        if (gatewayStopped) late.push(e["runtime"])
        stopped.add(String(e["runtime"]))
      }
    }
    expect(late).toEqual([])
    expect(gatewayStopped).toBe(true)
    for (const runtime of ["llm", "image", "tts", "stt"]) expect([...stopped]).toContain(runtime)
  }, 180_000)
})

describe("runtime_port_test.go", () => {
  // The flag reaches every runtime it can start here, on a real gateway: a scratch gateway must not
  // need five flags to stay off another gateway's ports.
  test("TestRuntimePortBaseServes", async () => {
    const base = await freeRun(5)
    if (base === undefined) return // Go skips: no free run of ports
    const g = await start(box.path("lab"), { ctxSize: 8192, runtimePortBase: base })
    try {
      await exerciseEveryModality(g)
      const reached: Record<string, boolean> = {}
      for (const [i, name] of ["llm", "stt", "tts", "image"].entries()) reached[name] = await dial(base + i)
      expect(reached).toEqual({ llm: true, stt: true, tts: true, image: true })
    } finally {
      await g.stop()
    }
  }, 120_000)
})
