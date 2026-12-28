// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { Deferred, Effect, Logger, References } from "effect"
import * as fs from "node:fs"
import * as net from "node:net"
import { join } from "node:path"
import {
  checkPortFree,
  listsListener,
  killAllBackends,
  LineSplitter,
  OUTPUT_LINE_BUFFER,
  type Process,
  type ProcessOptions,
  startProcess
} from "../../src/runtime/process.ts"
import { pidExists } from "../../src/runtime/survivors.ts"
import { failureOf, run, serveLocal, setEnv, sleep, waitFor } from "../effects.ts"
import { afterTest, tempDir } from "../tempDirs.ts"

const start = async (bin: string, args: ReadonlyArray<string>, options: ProcessOptions = {}) => {
  const p = await run(startProcess("child", bin, args, options))
  afterTest(() => run(p.stop(1000)))
  return p
}

/** Runs a shell script as the process; `$1` is a file for it to name a pid in. */
const script = async (text: string, options?: ProcessOptions) => {
  const pidFile = join(tempDir(), "pid")
  const p = await start("/bin/sh", ["-c", text, "sh", pidFile], options)
  const namedPid = async () => {
    await waitFor("a pid", () => fs.existsSync(pidFile) && Number(fs.readFileSync(pidFile, "utf8")) > 1)
    return Number(fs.readFileSync(pidFile, "utf8"))
  }
  return { p, namedPid }
}

const ends = (p: Process, ms: number) => run(Deferred.await(p.done).pipe(Effect.timeout(ms)))

test("done waits for the whole group", async () => {
  const { p, namedPid } = await script(`sleep 60 & echo $! > "$1"; exit 0`)
  const pid = await namedPid()
  await ends(p, 10_000)
  expect(pidExists(pid)).toBe(false)
}, 30_000)

test("stop waits for the whole group", async () => {
  const { p, namedPid } = await script(`trap 'exit 0' TERM; sh -c "trap '' TERM; exec sleep 60" & echo $! > "$1"; wait`)
  const pid = await namedPid()
  await sleep(100)
  await run(p.stop(5000))
  expect(pidExists(pid)).toBe(false)
}, 30_000)

test("killAllBackends kills every live group at once", async () => {
  const p = await start("/bin/sleep", ["30"])
  expect(killAllBackends()).toBeGreaterThanOrEqual(1)
  await ends(p, 10_000)
  expect(p.exitErr()).toBe("signal: killed")
}, 30_000)

/** Counts the numeric lines that reach the log, taking a while over each. */
const counter = (delayMs = 0) => {
  let lines = 0
  const count = Effect.andThen(
    delayMs > 0 ? Effect.sleep(delayMs) : Effect.void,
    Effect.sync(() => void lines++)
  )
  return { onLine: (line: string) => (/^\d+$/.test(line) ? count : Effect.void), lines: () => lines }
}

test.each([
  ["at once", 40_000, 0, {}],
  ["to a log slower than the wait for silence", 2000, 0.05, { drainLimitMs: 300 }]
])(
  "all a process wrote before it exited is logged: %s",
  async (_, lines, delayMs, options) => {
    const log = counter(delayMs)
    const p = await start("/bin/sh", ["-c", `seq 1 ${lines}`], { onLine: log.onLine, ...options })
    await ends(p, 30_000)
    await waitFor("every line", () => log.lines() >= lines, 30_000)
    expect(log.lines()).toBe(lines)
  },
  60_000
)

test("with nothing holding its output, a process does not wait for the limit", async () => {
  const log = counter()
  const p = await start("/bin/sh", ["-c", "echo 1"], { onLine: log.onLine, drainLimitMs: 60_000 })
  await ends(p, 30_000)
  expect(log.lines()).toBe(1)
}, 40_000)

/** A descendant in a session of its own that names its pid, then runs the perl given. */
const escaped = (perl: string) =>
  `perl -MPOSIX -e 'POSIX::setsid(); open(F, ">", $ARGV[0]) or die; print F $$; close F; ${perl}' "$1" &
while [ ! -s "$1" ]; do :; done`

test.each([
  ["holds its output", "sleep 60", {}],
  ["keeps writing", `$|=1; while (1) { print "1\\n"; select(undef, undef, undef, 0.05) }`, { drainCapMs: 3000 }]
])(
  "a process ends while a descendant outside its group %s",
  async (_, perl, options) => {
    const { p, namedPid } = await script(escaped(perl), options)
    const pid = await namedPid()
    afterTest(() => process.kill(pid, "SIGKILL"))
    await ends(p, 15_000)
    expect(pidExists(pid)).toBe(true)
  },
  30_000
)

test("a line longer than any buffer costs only itself", async () => {
  const log = counter()
  const long = `head -c 3000000 /dev/zero | tr '\\0' x; echo; echo 1; echo 2`
  const p = await start("/bin/sh", ["-c", long], { onLine: log.onLine })
  await ends(p, 15_000)
  expect(log.lines()).toBe(2)
  expect(p.startupLog().length).toBe(OUTPUT_LINE_BUFFER + "\n1\n2\n".length)
}, 30_000)

test("line splitting keeps the start of a long line and drops carriage returns", () => {
  const lines: Array<string> = []
  const splitter = new LineSplitter((line) => lines.push(new TextDecoder().decode(line)))
  for (const part of ["a\r\nb", "c\n", "x".repeat(OUTPUT_LINE_BUFFER + 10), "tail\nlast"]) {
    splitter.push(new TextEncoder().encode(part))
  }
  splitter.end()
  expect(lines).toEqual(["a", "bc", "x".repeat(OUTPUT_LINE_BUFFER), "last"])
})

test("with debug off, output reaches no log", async () => {
  const logged: Array<string> = []
  const logger = Logger.make((o) => void logged.push(String(o.message)))
  const p = await run(
    startProcess("child", "/bin/sh", ["-c", "echo https://user:pw@example.com/x?token=secret"]).pipe(
      Effect.provide(Logger.layer([logger])),
      Effect.provideService(References.MinimumLogLevel, "Info")
    )
  )
  await ends(p, 10_000)
  expect(logged.join()).not.toContain("example.com")
  expect(new TextDecoder().decode(p.startupLog())).toContain("example.com")
})

test("a healthy answer from another server does not count, unless the launch may serve from outside", async () => {
  const { url } = serveLocal(() => new Response(""))
  const exited = await start("/bin/sh", ["-c", "exit 1"])
  expect(await failureOf(exited.waitHealthy(url, 5000))).toBeDefined()
  const running = await start("/bin/sleep", ["30"])
  expect((await failureOf(running.waitHealthy(url, 5000)))?.message).toContain(String(process.pid))
  running.foreignListenerOK = true
  expect(await failureOf(running.waitHealthy(url, 5000))).toBeUndefined()
}, 30_000)

test("waitHealthy's failure names the time it waited", async () => {
  const p = await start("/bin/sleep", ["30"])
  const failed = await failureOf(p.waitHealthy("http://127.0.0.1:9/health", 300))
  expect(failed?.message).toBe("child did not become healthy within 300ms")
}, 30_000)

const listen = (host: string) =>
  new Promise<{ port: number; close: () => void }>((done) => {
    const server = net.createServer()
    const close = () => void server.close()
    afterTest(close)
    server.listen(0, host, () => done({ port: (server.address() as net.AddressInfo).port, close }))
  })

test("a port is free once its listener goes, and a held one is refused with its holder", async () => {
  const leaving = await listen("127.0.0.1")
  setTimeout(leaving.close, 200)
  expect(await failureOf(checkPortFree("127.0.0.1", leaving.port))).toBeUndefined()
  const held = await listen("127.0.0.1")
  const refused = await failureOf(checkPortFree("127.0.0.1", held.port))
  expect(refused?.message).toContain(String(held.port))
  expect(refused?.message).toContain(`(pid ${process.pid})`)
  expect(await failureOf(checkPortFree("127.0.0.1", (await listen("::")).port))).toBeDefined()
}, 30_000)

test("only a listener holds a port, not a connection that has closed", () => {
  const table = (state: string, port: string) =>
    `  sl  local_address rem_address   st tx_queue rx_queue\n   0: 0100007F:${port} 0100007F:8A78 ${state} 00000000:00000000\n`
  expect(listsListener(table("0A", "46A0"), 18080)).toBe(true)
  expect(listsListener(table("06", "46A0"), 18080)).toBe(false)
  expect(listsListener(table("0A", "46A1"), 18080)).toBe(false)
  expect(listsListener(table("0A", "0050"), 80)).toBe(true)
})

test("a backend gets what it is launched with, and nothing else the gateway was started with", async () => {
  setEnv({ DATABASE_URL: "planted-url", LLAMA_API_KEY: "planted-key", GGML_INHERITED: "inherited-value" })
  const lines: Array<string> = []
  const onLine = (line: string) => Effect.sync(() => lines.push(line))
  await ends(await start("/usr/bin/env", [], { env: { LLAMA_API_KEY: "launch-key" }, onLine }), 60_000)
  expect(lines.join("\n")).not.toContain("planted-")
  expect(lines).toContain("GGML_INHERITED=inherited-value")
  expect(lines).toContain("LLAMA_API_KEY=launch-key")
}, 30_000)
