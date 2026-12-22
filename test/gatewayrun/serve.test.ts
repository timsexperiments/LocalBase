// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A whole run: what it refuses, how it stops during startup, and what a second signal does. */
import { afterEach, expect, test } from "bun:test"
import { Effect, Exit, Fiber, Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { BadInput, run, type ServeOptions } from "../../src/gatewayrun/run.ts"
import { ownerStateOf } from "../../src/root/lock.ts"
import { releaseBuild } from "../../src/version/version.ts"
import { cleanupStack, makeRoot, ports } from "../fixture.ts"
import { startGateway } from "./cli.ts"

const undo = cleanupStack()
afterEach(undo.run)

/** serve --no-auth as an ordinary user on a new root, and what it told its reporter, in order. */
const prepared = (more: Partial<ServeOptions> = {}) => {
  const { root, cleanup } = makeRoot()
  undo.add(cleanup)
  const reported: Array<string> = []
  const { gateway, llm } = ports()
  const options: ServeOptions = {
    root,
    host: "127.0.0.1",
    port: gateway,
    llmPort: llm,
    auth: false,
    authMode: "either",
    eventsToStderr: false,
    effectiveUid: () => 501,
    media: { stt: { off: true }, tts: { off: true }, image: { off: true }, video: { off: true } },
    reporter: {
      streaming: () => reported.push("streaming"),
      started: () => reported.push("started"),
      stopped: () => reported.push("stopped")
    },
    ...more
  }
  return { root, options, reported }
}

const failureOf = async (options: ServeOptions) =>
  Result.getOrThrow(Result.flip(await Effect.runPromise(Effect.result(run(options)))))

test("root is refused before anything is opened: what it downloads and reads would run as root", async () => {
  const { root, options, reported } = prepared({ effectiveUid: () => 0 })
  const before = fs.readdirSync(root).sort()
  const err = await failureOf(options)
  expect(err).toBeInstanceOf(BadInput)
  expect((err as BadInput).message).toMatch(/Refusing to serve as root.*--allow-root/s)
  expect([reported, fs.readdirSync(root).sort()]).toEqual([[], before])
})

test.each([
  ["root, when that's allowed", { effectiveUid: () => 0, allowRoot: true }],
  ["an ordinary user", {}]
])("a run as %s that can't listen lets go of the root", async (_, who) => {
  const holder = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => {} } })
  undo.add(() => holder.stop(true))
  const { root, options, reported } = prepared({ ...who, port: holder.port })
  expect(String((await failureOf(options)) as Error)).toContain("EADDRINUSE")
  expect(reported).toEqual(["streaming"])
  expect(ownerStateOf(root).state).toBe("missing")
})

test("a stop during startup lets it finish starting, and stops in order", async () => {
  let fiber: Fiber.Fiber<void, unknown> | undefined
  const { root, options, reported } = prepared({
    afterSignals: () => setTimeout(() => fiber && Effect.runFork(Fiber.interrupt(fiber)), 0)
  })
  fiber = Effect.runFork(run(options))
  const exit = await Effect.runPromise(Fiber.await(fiber))
  expect(Exit.hasInterrupts(exit) || Exit.isSuccess(exit)).toBe(true)
  expect(reported).toEqual(["streaming", "started", "stopped"])
  expect(ownerStateOf(root).state).toBe("missing")
  expect(fs.readFileSync(join(root, "logs", "events.jsonl"), "utf8")).toContain('"eventName":"gateway.stopped"')
}, 60_000)

test("a bad OTEL_* variable refuses to start, saying what it may be", async () => {
  const g = await startGateway(undo, { env: { OTEL_TRACES_SAMPLER: "nonsense" } })
  expect(await g.stop()).toBeGreaterThan(0)
  expect(g.output()).toContain("OTEL_TRACES_SAMPLER: must be one of")
}, 30_000)

test.skipIf(releaseBuild())(
  "a second signal during a stop that's stuck ends the process at once",
  async () => {
    const BEFORE_THE_STUCK_STOP_GIVES_UP = 5_000
    const g = await startGateway(undo, { env: { LOCALBASE_LAB_STOP_STUCK: "1" } })
    g.proc.kill("SIGINT")
    await g.until("gateway.stopping")
    const asked = Date.now()
    g.proc.kill("SIGINT")
    await g.proc.exited
    expect(Date.now() - asked).toBeLessThan(BEFORE_THE_STUCK_STOP_GIVES_UP)
    expect(g.proc.signalCode ?? g.proc.exitCode).toEqual(g.proc.signalCode === null ? 130 : "SIGINT")
    expect(g.output()).not.toMatch(/gateway\.(stopped|stop-abandoned)/)
  },
  60_000
)
