// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A whole run (internal/gatewayrun's run_test.go): the root refusal before the root is opened, a run
 * as root when asked to, a stop that comes while the run is still starting, the GitHub sign-in that is
 * ignored, and a second signal during a stop.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { Cause, Effect, Exit, Fiber } from "effect"
import * as fs from "node:fs"
import * as net from "node:net"
import { join } from "node:path"
import { BadInput, LAB_STOP_STUCK_ENV, run, type Reporter, type ServeOptions } from "../../src/gatewayrun/run.ts"
import { ownerStateOf } from "../../src/root/lock.ts"
import { releaseBuild } from "../../src/version/version.ts"
import { ensureFakeBackend, makeRoot, ports } from "../fixture.ts"

/** What a run told its reporter, in order. */
const calls = () => {
  const got: Array<string> = []
  const reporter: Reporter = {
    streaming: () => got.push("streaming"),
    started: () => got.push("started"),
    stopped: () => got.push("stopped")
  }
  return { got, reporter }
}

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

/** serve --no-auth on a port, as a user who isn't root, on a configured root. */
const runOptions = (root: string, port: number, reporter: Reporter): ServeOptions => {
  const p = ports()
  return {
    root,
    host: "127.0.0.1",
    port,
    llmPort: p.llm,
    auth: false,
    authMode: "either",
    eventsToStderr: false,
    effectiveUid: () => 501,
    media: { stt: { off: true }, tts: { off: true }, image: { off: true }, video: { off: true } },
    reporter
  }
}

const failureOf = (exit: Exit.Exit<unknown, unknown>): unknown => {
  if (!Exit.isFailure(exit)) return undefined
  const reason = exit.cause.reasons.find(Cause.isFailReason)
  return reason?.error
}

describe("run", () => {
  // A gateway runs the backends it downloads and reads model files from anywhere, so as root all of
  // that runs as root. It stops before it opens the root, binds or changes anything, unless asked not
  // to, and says how to go ahead.
  test("refuses root before opening it", async () => {
    const { root, cleanup } = makeRoot()
    cleanups.push(cleanup)
    const before = fs.readdirSync(root).sort()
    const { got, reporter } = calls()
    const exit = await Effect.runPromiseExit(
      run({ ...runOptions(root, ports().gateway, reporter), effectiveUid: () => 0 })
    )
    const err = failureOf(exit)
    expect(err).toBeInstanceOf(BadInput)
    const message = err instanceof BadInput ? err.message : ""
    expect(message).toContain("Refusing to serve as root")
    expect(message).toContain("--allow-root")
    expect(got).toEqual([])
    expect(fs.readdirSync(root).sort()).toEqual(before)
  })

  // The port here is held, so getting past the check ends at the bind and not in serving.
  test.each([
    ["root, allowed", 0, true],
    ["an ordinary user", 501, false]
  ] as const)("as %s, the run gets as far as the bind", async (_name, uid, allowRoot) => {
    const { root, cleanup } = makeRoot()
    cleanups.push(cleanup)
    const held = net.createServer()
    await new Promise<void>((resolve) => held.listen(0, "127.0.0.1", resolve))
    cleanups.push(() => held.close())
    const address = held.address()
    const port = typeof address === "object" && address !== null ? address.port : 0
    const { got, reporter } = calls()
    const exit = await Effect.runPromiseExit(
      run({ ...runOptions(root, port, reporter), effectiveUid: () => uid, allowRoot })
    )
    const err = failureOf(exit)
    expect(err).toBeDefined()
    expect(err).not.toBeInstanceOf(BadInput)
    expect(String(err instanceof Error ? err.message : err)).toContain("EADDRINUSE")
    expect(got).toEqual(["streaming"])
    // What it opened is closed, and the root's lock let go.
    expect(ownerStateOf(fs.realpathSync(root)).state).toBe("missing")
  })

  // A stop that arrives while the run is still starting waits its turn: it finishes starting, stops
  // in order, closes what it opened and releases the root's lock.
  test("a stop during startup stops in order", async () => {
    const { root, cleanup } = makeRoot()
    cleanups.push(cleanup)
    const { got, reporter } = calls()
    let fiber: Fiber.Fiber<void, unknown> | undefined
    const options: ServeOptions = {
      ...runOptions(root, ports().gateway, reporter),
      afterSignals: () => setTimeout(() => fiber && Effect.runFork(Fiber.interrupt(fiber)), 0)
    }
    fiber = Effect.runFork(run(options))
    const exit = await Effect.runPromise(Fiber.await(fiber))
    expect(Exit.hasInterrupts(exit) || Exit.isSuccess(exit)).toBe(true)
    expect(failureOf(exit)).toBeUndefined()
    expect(got).toEqual(["streaming", "started", "stopped"])
    expect(ownerStateOf(fs.realpathSync(root)).state).toBe("missing")
    expect(fs.readFileSync(join(root, "logs", "events.jsonl"), "utf8")).toContain('"eventName":"gateway.stopped"')
  }, 60_000)
})

/** Runs serve on root until it has started, then stops it as a signal would, and gives its events. */
const runAndStop = async (options: ServeOptions): Promise<string> => {
  let fiber: Fiber.Fiber<void, unknown> | undefined
  const reporter: Reporter = {
    started: () => setTimeout(() => fiber && Effect.runFork(Fiber.interrupt(fiber)), 0),
    stopped: () => {}
  }
  fiber = Effect.runFork(run({ ...options, reporter }))
  const exit = await Effect.runPromise(Fiber.await(fiber))
  expect(failureOf(exit)).toBeUndefined()
  return fs.readFileSync(join(options.root ?? "", "logs", "events.jsonl"), "utf8")
}

// GitHub OAuth was dropped (DESIGN §11): a registration of it is kept in the file for a rollback, and
// the run says, once per registration, that it offers no sign-in (run.go's auth.registration-ignored).
test("a GitHub sign-in registration is logged as ignored", async () => {
  const { root, cleanup } = makeRoot()
  cleanups.push(cleanup)
  fs.writeFileSync(
    join(root, "ui-access.json"),
    JSON.stringify({
      provider: {
        kind: "direct",
        registrations: [
          { kind: "magic-link", id: "mail", name: "Email" },
          { kind: "github-oauth", id: "gh", name: "GitHub", clientId: "c", clientSecret: "s" }
        ]
      },
      origin: "https://lb.example.com",
      permissions: []
    }),
    { mode: 0o600 }
  )
  const events = (await runAndStop({ ...runOptions(root, ports().gateway, calls().reporter), auth: true }))
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
  const ignored = events.filter((e) => e["eventName"] === "auth.registration-ignored")
  expect(ignored.map((e) => e["message"])).toEqual([
    "GitHub sign-in (gh) is not supported by this version and is ignored."
  ])
  expect(ignored[0]?.["severity"]).toBe("warn")
}, 60_000)

// Once the stop on a signal has begun, a second one ends the process at once (Go's signal.Stop), even
// when the stop itself never returns (a lab build's stuck stop).
test.skipIf(releaseBuild())(
  "a second signal during the stop ends the process at once",
  async () => {
    const { root, cleanup } = makeRoot()
    cleanups.push(cleanup)
    const p = ports()
    let output = ""
    const proc = Bun.spawn(
      [
        "bun",
        join(import.meta.dir, "../../src/main.ts"),
        "serve",
        "--root",
        root,
        "--port",
        String(p.gateway),
        "--llm-port",
        String(p.llm),
        "--no-stt",
        "--no-tts",
        "--no-image",
        "--no-video"
      ],
      {
        env: { ...process.env, LOCALBASE_LLAMA_SERVER: ensureFakeBackend(), [LAB_STOP_STUCK_ENV]: "1" },
        stdout: "pipe",
        stderr: "pipe"
      }
    )
    const collect = async (stream: ReadableStream<Uint8Array>) => {
      for await (const chunk of stream) output += new TextDecoder().decode(chunk)
    }
    void collect(proc.stdout)
    void collect(proc.stderr)
    cleanups.push(() => proc.kill("SIGKILL"))
    const until = async (cond: () => boolean) => {
      for (let i = 0; i < 200 && !cond(); i++) await Bun.sleep(50)
      expect(cond()).toBe(true)
    }
    await until(() => output.includes("listening on"))
    proc.kill("SIGINT")
    await until(() => output.includes("gateway.stopping"))
    const asked = Date.now()
    proc.kill("SIGINT")
    await proc.exited
    // Well before the 12 s kill and the 13.5 s exit the stuck stop would otherwise wait for.
    expect(Date.now() - asked).toBeLessThan(5_000)
    expect(proc.signalCode ?? proc.exitCode).toEqual(proc.signalCode === null ? 130 : "SIGINT")
    expect(output).not.toContain("gateway.stopped")
    expect(output).not.toContain("gateway.stop-abandoned")
  },
  60_000
)
