// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/runtime group_test.go, output_loss_test.go, output_cost_test.go, port_ownership_test.go
// (the process parts), backend_env_test.go (a started backend) and survivors_test.go's
// TestWaitHealthyRejectsForeignListener: the supervised process.
import { BunServices } from "@effect/platform-bun"
import { afterAll, expect, test } from "bun:test"
import { Deferred, Effect, Logger, References } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import * as fs from "node:fs"
import * as net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  checkPortFree,
  durationText,
  killAllBackends,
  LineSplitter,
  OUTPUT_LINE_BUFFER,
  type ProcessOptions,
  startProcess
} from "../../src/runtime/process.ts"
import { pidExists } from "../../src/runtime/survivors.ts"

const dirs: Array<string> = []
const tempDir = () => {
  const d = fs.mkdtempSync(join(tmpdir(), "lb-process-"))
  dirs.push(d)
  return d
}
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

const run = <A, E>(e: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>): Promise<A> =>
  Effect.runPromise(e.pipe(Effect.provide(BunServices.layer)))

const start = (bin: string, args: ReadonlyArray<string>, options: ProcessOptions = {}) =>
  run(startProcess("child", bin, args, options))

const awaitDone = (p: { done: Deferred.Deferred<void> }, ms: number) =>
  Effect.runPromise(
    Deferred.await(p.done).pipe(
      Effect.as(true),
      Effect.timeoutOrElse({ duration: ms, orElse: () => Effect.succeed(false) })
    )
  )

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A wrapper that started the real server and exited; child() is the server's pid. */
const wrapper = async (script: string) => {
  const out = join(tempDir(), "child")
  const p = await start("/bin/sh", ["-c", script.replaceAll("$OUT", out)])
  const child = async () => {
    for (const deadline = Date.now() + 3000; Date.now() < deadline; await sleep(10)) {
      const n = Number(fs.existsSync(out) ? fs.readFileSync(out, "utf8").trim() : "")
      if (n > 0) return n
    }
    throw new Error("the wrapper reported no child")
  }
  return { p, child }
}

test("done waits for the whole group", async () => {
  const { p, child } = await wrapper(`sleep 60 & echo $! > $OUT; exit 0`)
  const pid = await child()
  expect(await awaitDone(p, 10_000)).toBe(true)
  expect(pidExists(pid)).toBe(false)
}, 30_000)

test("stop waits for the whole group", async () => {
  const { p, child } = await wrapper(`trap 'exit 0' TERM; sh -c "trap '' TERM; exec sleep 60" & echo $! > $OUT; wait`)
  const pid = await child()
  await sleep(100)
  await Effect.runPromise(p.stop(5000))
  expect(pidExists(pid)).toBe(false)
}, 30_000)

/** Counts the numeric lines that reach the log, taking a while over each. */
const counter = (delayMs: number) => {
  let n = 0
  const onLine = (line: string) =>
    /^\d+$/.test(line)
      ? (delayMs > 0 ? Effect.sleep(delayMs) : Effect.void).pipe(Effect.andThen(Effect.sync(() => n++)))
      : Effect.void
  return { onLine, count: () => n }
}

const settled = async (count: () => number) => {
  for (let last = -1; count() !== last; await sleep(600)) last = count()
  return count()
}

test("what a process wrote before it exited reaches the log", async () => {
  const c = counter(0)
  const p = await start("/bin/sh", ["-c", "seq 1 40000"], { onLine: c.onLine })
  await awaitDone(p, 30_000)
  expect(await settled(c.count)).toBe(40000)
}, 60_000)

test("the wait is on silence, not on how long the log takes", async () => {
  const c = counter(0.05)
  const p = await start("/bin/sh", ["-c", "seq 1 2000"], { onLine: c.onLine, drainLimitMs: 300 })
  await awaitDone(p, 30_000)
  expect(await settled(c.count)).toBe(2000)
}, 60_000)

const descendant = (pidFile: string) => () => {
  try {
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim())
    if (pid > 1) process.kill(pid, "SIGKILL")
  } catch {
    // never started
  }
}

test("a process ends while a descendant outside its group holds its output", async () => {
  const pidFile = join(tempDir(), "pid")
  const script = `perl -MPOSIX -e 'POSIX::setsid(); open(F, ">", $ARGV[0]) or die; print F $$; close F; sleep 60' "$1" &
while [ ! -s "$1" ]; do :; done
echo started`
  const p = await start("/bin/sh", ["-c", script, "sh", pidFile])
  try {
    expect(await awaitDone(p, 15_000)).toBe(true)
    expect(fs.existsSync(pidFile)).toBe(true)
  } finally {
    descendant(pidFile)()
  }
}, 30_000)

test("a descendant that keeps writing meets the cap", async () => {
  const pidFile = join(tempDir(), "pid")
  const script = `perl -MPOSIX -e 'POSIX::setsid(); open(F, ">", $ARGV[0]) or die; print F $$; close F; $|=1; while (1) { print "1\\n"; select(undef, undef, undef, 0.05) }' "$1" &
while [ ! -s "$1" ]; do :; done`
  const c = counter(0)
  const p = await start("/bin/sh", ["-c", script, "sh", pidFile], { onLine: c.onLine, drainCapMs: 3000 })
  try {
    expect(await awaitDone(p, 15_000)).toBe(true)
    expect(c.count()).toBeGreaterThan(0)
  } finally {
    descendant(pidFile)()
  }
}, 30_000)

test("with nothing holding its output, a process does not wait for the limit", async () => {
  const c = counter(0)
  const p = await start("/bin/sh", ["-c", "echo 1"], { onLine: c.onLine, drainLimitMs: 60_000 })
  expect(await awaitDone(p, 30_000)).toBe(true)
  expect(c.count()).toBe(1)
}, 40_000)

test("a line longer than any buffer costs only itself", async () => {
  const c = counter(0)
  const p = await start("/bin/sh", ["-c", `head -c 3000000 /dev/zero | tr '\\0' x; echo; echo 1; echo 2`], {
    onLine: c.onLine
  })
  expect(await awaitDone(p, 15_000)).toBe(true)
  expect(c.count()).toBe(2)
  // The capture keeps at most a line's buffer of it.
  const log = p.startupLog()
  expect(log.length).toBe(OUTPUT_LINE_BUFFER + 1 + 2 + 2)
}, 30_000)

test("line splitting keeps the start of a long line and drops carriage returns", () => {
  const lines: Array<string> = []
  const s = new LineSplitter((l) => lines.push(new TextDecoder().decode(l)))
  const enc = new TextEncoder()
  s.push(enc.encode("a\r\nb"))
  s.push(enc.encode("c\n"))
  s.push(new Uint8Array(OUTPUT_LINE_BUFFER + 10).fill(120))
  s.push(enc.encode("tail\nlast"))
  s.end()
  expect(lines.length).toBe(4)
  expect(lines[0]).toBe("a")
  expect(lines[1]).toBe("bc")
  expect(lines[2]!.length).toBe(OUTPUT_LINE_BUFFER)
  expect(lines[3]).toBe("last")
})

test("with debug off, output reaches no log", async () => {
  const seen: Array<string> = []
  const logger = Logger.make((o) => {
    seen.push(String(o.message))
  })
  const p = await Effect.runPromise(
    startProcess("child", "/bin/sh", ["-c", "echo https://user:pw@example.com/x?token=secret"]).pipe(
      Effect.provide(Logger.layer([logger])),
      Effect.provideService(References.MinimumLogLevel, "Info"),
      Effect.provide(BunServices.layer)
    )
  )
  await awaitDone(p, 10_000)
  expect(seen.filter((m) => m.includes("example.com"))).toEqual([])
  // The capture keeps the raw bytes all the same.
  expect(new TextDecoder().decode(p.startupLog())).toContain("example.com")
})

test("a healthy answer from another server does not count once the child has exited", async () => {
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") })
  try {
    const p = await start("/bin/sh", ["-c", "exit 1"])
    const r = await run(Effect.result(p.waitHealthy(`http://127.0.0.1:${srv.port}`, 5000)))
    expect(r._tag).toBe("Failure")
  } finally {
    srv.stop(true)
  }
}, 30_000)

test("waitHealthy refuses a listener outside the process group", async () => {
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") })
  const p = await start("/bin/sleep", ["30"])
  try {
    const r = await run(Effect.result(p.waitHealthy(`http://127.0.0.1:${srv.port}`, 5000)))
    expect(r._tag).toBe("Failure")
    if (r._tag === "Failure") expect(r.failure.message).toContain(String(process.pid))
    p.foreignListenerOK = true // a custom launch may serve from outside its group
    const ok = await run(Effect.result(p.waitHealthy(`http://127.0.0.1:${srv.port}`, 5000)))
    expect(ok._tag).toBe("Success")
  } finally {
    await Effect.runPromise(p.stop(1000))
    srv.stop(true)
  }
}, 30_000)

test("waitHealthy's budget names the time in Go's words", async () => {
  const p = await start("/bin/sleep", ["30"])
  try {
    const r = await run(Effect.result(p.waitHealthy("http://127.0.0.1:9/health", 300)))
    expect(r._tag === "Failure" && r.failure.message).toBe("child did not become healthy within 300ms")
  } finally {
    await Effect.runPromise(p.stop(1000))
  }
  expect([durationText(60_000), durationText(180_000), durationText(5_000), durationText(1_500)]).toEqual([
    "1m0s",
    "3m0s",
    "5s",
    "1.5s"
  ])
}, 30_000)

const listen = (host: string) =>
  new Promise<net.Server>((resolve) => {
    const s = net.createServer()
    s.listen(0, host, () => resolve(s))
  })
const portOf = (s: net.Server) => (s.address() as net.AddressInfo).port

test("checkPortFree waits for a release and names a held port", async () => {
  const ln = await listen("127.0.0.1")
  const port = portOf(ln)
  setTimeout(() => ln.close(), 200)
  expect((await run(Effect.result(checkPortFree("127.0.0.1", port))))._tag).toBe("Success")
  const busy = await listen("127.0.0.1")
  try {
    const r = await run(Effect.result(checkPortFree("127.0.0.1", portOf(busy))))
    expect(r._tag).toBe("Failure")
    if (r._tag === "Failure") {
      expect(r.failure.message).toContain(String(portOf(busy)))
      // lsof names this process as the listener.
      expect(r.failure.message).toContain(`(pid ${process.pid})`)
    }
  } finally {
    busy.close()
  }
}, 30_000)

test("checkPortFree sees a wildcard listener", async () => {
  const ln = await listen("::")
  try {
    expect((await run(Effect.result(checkPortFree("127.0.0.1", portOf(ln)))))._tag).toBe("Failure")
  } finally {
    ln.close()
  }
}, 30_000)

test("a backend does not get the gateway's credentials", async () => {
  process.env.LOCALBASE_API_KEY = "planted-key"
  process.env.HF_TOKEN = "planted-token"
  process.env.OTEL_EXPORTER_OTLP_HEADERS = "planted-headers"
  process.env.KEPT_FOR_THE_BACKEND = "kept-value"
  try {
    for (const env of [
      undefined,
      ["LOCALBASE_SERVICE_TOKEN=planted-service", "HF_TOKEN=planted-token", "KEPT_FOR_THE_BACKEND=kept-value"]
    ]) {
      const lines: Array<string> = []
      const p = await start("/usr/bin/env", [], {
        env,
        onLine: (l) => Effect.sync(() => lines.push(l))
      })
      expect(await awaitDone(p, 60_000)).toBe(true)
      const got = lines.join("\n")
      expect(got).not.toContain("planted-")
      expect(got).toContain("kept-value")
    }
  } finally {
    for (const k of ["LOCALBASE_API_KEY", "HF_TOKEN", "OTEL_EXPORTER_OTLP_HEADERS", "KEPT_FOR_THE_BACKEND"]) {
      delete process.env[k]
    }
  }
}, 30_000)

test("killAllBackends kills every live group at once", async () => {
  const p = await start("/bin/sleep", ["30"])
  expect(killAllBackends()).toBeGreaterThanOrEqual(1)
  expect(await awaitDone(p, 10_000)).toBe(true)
  expect(p.exitErr()).toBe("signal: killed")
}, 30_000)
