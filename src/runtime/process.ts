// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** One supervised backend process. */
import { supervise } from "../windows/job.ts"
import { Context, Deferred, Duration, Effect, Exit, Fiber, LogLevel, References, Scope, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { spawnSync } from "node:child_process"
import * as http from "node:http"
import * as fs from "node:fs"
import * as net from "node:net"
import * as ChildEnv from "../childenv/childenv.ts"
import type { Endpoint } from "./access.ts"
import { failure, type LaunchError, type RuntimeError } from "./errors.ts"
import { redactOutputURLs } from "./events.ts"
import { loaderRefusal } from "./linuxLibraries.ts"
import { groupAlive, linuxStat, listenerPIDs, startGuard } from "./survivors.ts"

/** How much output is kept for the placement check and startup errors. */
export const STARTUP_CAPTURE = 4 << 20
/** How much of one output line is logged. */
export const MAX_LOG_LINE = 4096
/** How much of one output line is kept for the startup capture. */
export const OUTPUT_LINE_BUFFER = 64 * 1024
export const OUTPUT_DRAIN_LIMIT_MS = 2_000
export const OUTPUT_DRAIN_CAP_MS = 20_000
/** How long a port may take to come free, for a backend that has just stopped. */
export const PORT_RELEASE_WAIT_MS = 1_000
export const GROUP_GRACE_MS = 2_000
/** How long a healthy answer waits to see the child survive. */
export const HEALTHY_SETTLE_MS = 100

export const DEFAULT_STARTUP_BUDGET_MS = 60_000
export const LARGE_STARTUP_BUDGET_MS = 180_000
export const STOP_GRACE_MS = 10_000
/** A backend still loading serves nobody yet: it gets a short grace after SIGTERM. */
export const LOAD_STOP_GRACE_MS = 2_000

/** How a process is supervised; the defaults are how the package runs. */
export interface ProcessOptions {
  /** The working directory ("" or undefined: inherit). */
  readonly cwd?: string | undefined
  /** Added to what the child inherits; undefined takes a variable out. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  /** Replace OUTPUT_DRAIN_LIMIT_MS and OUTPUT_DRAIN_CAP_MS (tests). */
  readonly drainLimitMs?: number | undefined
  readonly drainCapMs?: number | undefined
  /** Receives each output line instead of the debug log (tests). */
  readonly onLine?: ((line: string) => Effect.Effect<void>) | undefined
}

const SIGNAL_TEXT: Readonly<Record<string, string>> = {
  SIGTERM: "terminated",
  SIGKILL: "killed",
  SIGINT: "interrupt",
  SIGHUP: "hangup",
  SIGQUIT: "quit",
  SIGSEGV: "segmentation fault",
  SIGABRT: "abort trap",
  SIGBUS: "bus error",
  SIGILL: "illegal instruction",
  SIGPIPE: "broken pipe"
}

/** "exit status N" or "signal: killed". */
export const exitText = (status: ChildProcessSpawner.ExitStatus | undefined): string => {
  if (status === undefined) return "unknown status"
  if (status._tag === "Exited") return `exit status ${status.code}`
  return `signal: ${SIGNAL_TEXT[status.signal] ?? status.signal}`
}

const quietKill = (target: number, signal: NodeJS.Signals) => {
  try {
    process.kill(target, signal)
  } catch {
    // gone already is what this wants
  }
}

/** The process group of pid, from /proc on Linux and ps elsewhere, or undefined. */
export const processGroup = (pid: number): number | undefined => {
  if (process.platform === "linux") return linuxStat(pid)?.group
  const r = spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], {
    timeout: 2000,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  })
  const n = r.status === 0 ? Number(r.stdout.trim()) : Number.NaN
  return Number.isInteger(n) && n > 0 ? n : undefined
}

const everyProcess = new Set<Process>()

/** The backends started and not yet seen to end. */
export const ProcessRegistry = Context.Reference<Set<Process>>("localbase/runtime/ProcessRegistry", {
  defaultValue: () => everyProcess
})

/**
 * Sends SIGKILL to every backend's process group at once and says how many. It is for a gateway out
 * of time to stop: the managers' own stops are one at a time and polite.
 */
export const killAllBackends = (): number => {
  for (const p of everyProcess) p.signal("SIGKILL")
  return everyProcess.size
}

/** Splits output into lines, keeping at most OUTPUT_LINE_BUFFER bytes of each. */
export class LineSplitter {
  private parts: Array<Uint8Array> = []
  private kept = 0
  /** The kept part of a line too long to keep was emitted; the rest is skipped up to its end. */
  private skipping = false

  constructor(private readonly emit: (line: Uint8Array) => void) {}

  push(chunk: Uint8Array): void {
    let start = 0
    while (start < chunk.length) {
      const nl = chunk.indexOf(10, start)
      const end = nl < 0 ? chunk.length : nl
      if (!this.skipping) {
        const room = OUTPUT_LINE_BUFFER - this.kept
        const take = Math.min(room, end - start)
        if (take > 0) {
          this.parts.push(chunk.subarray(start, start + take))
          this.kept += take
        }
        if (this.kept >= OUTPUT_LINE_BUFFER && (nl < 0 || end - start > take)) {
          // A full buffer counts as a line, and the rest of the line is dropped.
          this.flush()
          this.skipping = true
        }
      }
      if (nl < 0) return
      if (this.skipping) this.skipping = false
      else this.flush()
      start = nl + 1
    }
  }

  /** End of output: a last line without a newline. */
  end(): void {
    if (!this.skipping && this.kept > 0) this.flush()
    this.skipping = false
  }

  private flush(): void {
    let line: Uint8Array
    if (this.parts.length === 1) line = this.parts[0]!
    else {
      line = new Uint8Array(this.kept)
      let at = 0
      for (const p of this.parts) {
        line.set(p, at)
        at += p.length
      }
    }
    if (line.length > 0 && line[line.length - 1] === 13) line = line.subarray(0, line.length - 1)
    this.parts = []
    this.kept = 0
    this.emit(line)
  }
}

const decoder = new TextDecoder()

export class Process {
  /** A custom launch may start something outside its group that serves the port (a container). */
  foreignListenerOK = false
  /** @internal */
  readonly startup: Array<Uint8Array> = []
  /** @internal */
  startupBytes = 0
  /** @internal */
  status: ChildProcessSpawner.ExitStatus | undefined
  /** @internal */
  exited = false

  constructor(
    readonly name: string,
    readonly pid: number,
    /** Completes when the process and its group are gone and its output has ended. */
    readonly done: Deferred.Deferred<void>,
    readonly closeJob?: () => void
  ) {}

  signal(signal: NodeJS.Signals) {
    if (this.closeJob) this.closeJob()
    else quietKill(-this.pid, signal)
  }
  /** The raw start of the backend's output (stdout and stderr, as lines arrive). */
  startupLog(): Uint8Array {
    const out = new Uint8Array(this.startupBytes)
    let at = 0
    for (const p of this.startup) {
      out.set(p, at)
      at += p.length
    }
    return out
  }

  /** Only meaningful once the process has exited. */
  exitErr(): string {
    return exitText(this.status)
  }

  /** @internal */
  capture(line: Uint8Array): void {
    if (this.startupBytes >= STARTUP_CAPTURE) return
    const copy = new Uint8Array(line.length + 1)
    copy.set(line)
    copy[line.length] = 10
    this.startup.push(copy)
    this.startupBytes += copy.length
  }

  /** Sends SIGTERM to the group, then SIGKILL after grace. It returns with the group gone. */
  stop(graceMs: number): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (Deferred.isDoneUnsafe(this.done)) return Effect.void
      this.signal("SIGTERM")
      return Deferred.await(this.done).pipe(
        Effect.timeoutOrElse({
          duration: graceMs,
          orElse: () => Effect.sync(() => this.signal("SIGKILL")).pipe(Effect.andThen(Deferred.await(this.done)))
        })
      )
    })
  }

  /** A pid listening on port from outside this process's group, or 0. */
  foreignListener(port: number): number {
    for (const pid of listenerPIDs(port)) {
      if (this.closeJob ? pid !== this.pid : processGroup(pid) !== this.pid) return pid
    }
    return 0
  }

  /** Polls url until it answers 200, the process exits, or the startup budget runs out. */
  waitHealthy(
    url: string,
    budgetMs: number,
    headers: Endpoint["headers"] = {}
  ): Effect.Effect<void, RuntimeError | LaunchError> {
    const self = this
    const exitedDuring = () => {
      const refusal =
        process.platform === "linux" ? loaderRefusal(self.name, decoder.decode(self.startupLog())) : undefined
      if (refusal !== undefined) return refusal
      const status = self.exitErr()
      const hint =
        process.platform === "win32" && status === "exit status 53"
          ? " (a required DLL may be missing; check the Microsoft Visual C++ x64 Redistributable)"
          : ""
      return failure(`${self.name} exited during startup: ${status}${hint}`)
    }
    return Effect.gen(function* () {
      const deadline = Date.now() + budgetMs
      while (true) {
        if (Deferred.isDoneUnsafe(self.done) || self.exited) return yield* exitedDuring()
        const ok = yield* probe(url, headers, Math.min(2000, Math.max(1, deadline - Date.now())))
        if (ok) {
          // An answer proves nothing if the child is gone: it may be another server on this port,
          // which the child failed to bind.
          const gone = yield* Deferred.await(self.done).pipe(
            Effect.as(true),
            Effect.timeoutOrElse({ duration: HEALTHY_SETTLE_MS, orElse: () => Effect.succeed(self.exited) })
          )
          if (gone) {
            return yield* failure(
              `${self.name} exited during startup, and another process answered on its port: ${self.exitErr()}`
            )
          }
          if (!self.foreignListenerOK) {
            const port = urlPort(url)
            if (port > 0) {
              const pid = self.foreignListener(port)
              if (pid !== 0) {
                return yield* failure(
                  `${self.name} did not answer its health check: pid ${pid}, outside its process group, is listening on port ${port}`
                )
              }
            }
          }
          return
        }
        const left = deadline - Date.now()
        if (left <= 0)
          return yield* failure(
            `${self.name} did not become healthy within ${Duration.format(Duration.millis(budgetMs))}`
          )
        const exited = yield* Deferred.await(self.done).pipe(
          Effect.as(true),
          Effect.timeoutOrElse({ duration: Math.min(250, left), orElse: () => Effect.succeed(false) })
        )
        if (exited) return yield* exitedDuring()
      }
    })
  }
}

/** The port of a URL, or 0. */
export const urlPort = (raw: string): number => {
  try {
    const p = new URL(raw).port
    return p === "" ? 0 : Number(p)
  } catch {
    return 0
  }
}

/** One GET of the health URL: whether it answered 200 in time. node:http ignores proxy variables. */
const probe = (url: string, headers: Endpoint["headers"], timeoutMs: number): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      resume(Effect.succeed(ok))
    }
    const req = http.get(url, { headers, timeout: timeoutMs }, (res) => {
      res.resume()
      res.once("end", () => finish(res.statusCode === 200))
      res.once("error", () => finish(false))
    })
    req.once("timeout", () => req.destroy())
    req.once("error", () => finish(false))
    return Effect.sync(() => req.destroy())
  })

/** Returns when the output has ended, or has stopped arriving, or at the cap, so `done` always comes. */
export const awaitOutput = (drained: Deferred.Deferred<void>, lines: () => number, quietMs: number, capMs: number) =>
  Effect.gen(function* () {
    const cap = Date.now() + capMs
    let seen = lines()
    while (true) {
      const left = cap - Date.now()
      if (left <= 0) return
      const ended = yield* Deferred.await(drained).pipe(
        Effect.as(true),
        Effect.timeoutOrElse({ duration: Math.min(quietMs, left), orElse: () => Effect.succeed(false) })
      )
      if (ended || Date.now() >= cap) return
      const now = lines()
      if (now === seen) return
      seen = now
    }
  })

/**
 * Ends what the leader left behind, such as the server a wrapper started, before anyone is told the
 * process is done: that server holds the memory and the port. The wait is bounded.
 */
export const endGroup = (name: string, pgid: number) =>
  Effect.gen(function* () {
    const gone = (ms: number) =>
      Effect.gen(function* () {
        const deadline = Date.now() + ms
        while (Date.now() < deadline) {
          if (!groupAlive(pgid)) return true
          yield* Effect.sleep(20)
        }
        return !groupAlive(pgid)
      })
    if (!groupAlive(pgid)) return
    quietKill(-pgid, "SIGTERM")
    if (yield* gone(GROUP_GRACE_MS)) return
    quietKill(-pgid, "SIGKILL")
    if (!(yield* gone(GROUP_GRACE_MS))) {
      yield* Effect.logWarning(
        "A backend's process group is still there after SIGKILL; its memory may not be free."
      ).pipe(Effect.annotateLogs({ event: "runtime.group-survived", runtime: name, pgid }))
    }
  })

/**
 * Launches bin with args in its own process group. Output lines are logged at debug level, bounded
 * per line, under the runtime's name. The process lives until it exits or is stopped, whatever
 * scope the caller is in.
 */
export const startProcess = Effect.fnUntraced(function* (
  name: string,
  bin: string,
  args: ReadonlyArray<string>,
  options: ProcessOptions = {}
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const minimum = yield* References.MinimumLogLevel
  const debug = LogLevel.isGreaterThanOrEqualTo("Debug", minimum)
  const env = { ...ChildEnv.inherited(), ...options.env }
  const scope = yield* Scope.make("sequential")
  const handle = yield* spawner
    .spawn(
      ChildProcess.make(bin, [...args], {
        cwd: options.cwd === "" ? undefined : options.cwd,
        env,
        extendEnv: false,
        stdin: "ignore",
        killSignal: "SIGKILL",
        forceKillAfter: "1 second"
      })
    )
    .pipe(
      Scope.provide(scope),
      Effect.tapError(() => Scope.close(scope, Exit.void)),
      Effect.mapError((e) => failure(e.message))
    )
  const done = yield* Deferred.make<void>()
  const closeJob =
    process.platform === "win32"
      ? yield* Effect.try({ try: () => supervise(handle.pid), catch: (e) => failure(String(e)) }).pipe(
          Effect.tapError(() => Scope.close(scope, Exit.void))
        )
      : undefined
  const proc = new Process(name, handle.pid, done, closeJob)
  const registry = yield* ProcessRegistry
  registry.add(proc)

  let lines = 0
  const drained = yield* Deferred.make<void>()
  let open = 2
  const onLine = options.onLine
  const drain = (stream: Stream.Stream<Uint8Array, unknown>) =>
    Effect.suspend(() => {
      const pending: Array<string> = []
      const splitter = new LineSplitter((line) => {
        proc.capture(line)
        // Only when someone keeps debug lines: the decoding and the redaction would otherwise run on
        // every line a backend prints, for nothing.
        if (onLine !== undefined) pending.push(decoder.decode(line))
        else if (debug) pending.push(redactOutputURLs(decoder.decode(line.subarray(0, MAX_LOG_LINE))))
        else lines++
      })
      const flush = Effect.suspend(() => {
        if (pending.length === 0) return Effect.void
        const batch = pending.splice(0)
        return Effect.forEach(
          batch,
          (text) =>
            Effect.sync(() => lines++).pipe(
              Effect.andThen(
                onLine !== undefined
                  ? onLine(text)
                  : Effect.logDebug(text).pipe(Effect.annotateLogs({ event: "runtime.output", runtime: name }))
              )
            ),
          { discard: true }
        )
      })
      return stream.pipe(
        Stream.runForEach((chunk) => Effect.sync(() => splitter.push(chunk)).pipe(Effect.andThen(flush))),
        Effect.ignore,
        Effect.andThen(Effect.sync(() => splitter.end())),
        Effect.andThen(flush)
      )
    }).pipe(Effect.ensuring(Effect.suspend(() => (--open === 0 ? Deferred.succeed(drained, undefined) : Effect.void))))
  const drains = [yield* Effect.forkIn(drain(handle.stdout), scope), yield* Effect.forkIn(drain(handle.stderr), scope)]

  const guard = closeJob ? { end: closeJob } : yield* startGuard(handle.pid)
  yield* Effect.gen(function* () {
    const status = yield* handle.exitStatus.pipe(Effect.option)
    proc.status = status._tag === "Some" ? status.value : undefined
    proc.exited = true
    guard?.end()
    if (!closeJob) yield* endGroup(name, handle.pid)
    yield* awaitOutput(
      drained,
      () => lines,
      options.drainLimitMs ?? OUTPUT_DRAIN_LIMIT_MS,
      options.drainCapMs ?? OUTPUT_DRAIN_CAP_MS
    )
    yield* Fiber.interruptAll(drains)
    yield* Scope.close(scope, Exit.void)
    registry.delete(proc)
    yield* Deferred.succeed(done, undefined)
  }).pipe(Effect.forkDetach)
  return proc
})

/** How long a startup line is awaited after a backend answers its health check. */
export const PLACEMENT_SETTLE_MS = 2000
const SETTLE_POLL_MS = 25

/** The startup output once it holds marker, or what there is after waitMs. */
export const startupLogWith = Effect.fnUntraced(function* (proc: Process, marker: string, waitMs: number) {
  const deadline = Date.now() + waitMs
  let log = Buffer.from(proc.startupLog())
  while (!log.includes(marker) && Date.now() < deadline) {
    yield* Effect.sleep(SETTLE_POLL_MS)
    log = Buffer.from(proc.startupLog())
  }
  return log
})

const LISTEN = "0A"
const TIME_WAIT = "06"

/**
 * Whether a port refuses a bind only because connections to it closed a moment ago, from the contents of
 * /proc/net/tcp and tcp6. A socket that is bound and not listening yet has no row there, so no row means held.
 */
export const onlyClosedConnections = (tables: string, port: number): boolean => {
  const local = ":" + port.toString(16).toUpperCase().padStart(4, "0")
  const states = tables
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([, address]) => address?.endsWith(local))
    .map(([, , , state]) => state)
  return states.includes(TIME_WAIT) && !states.includes(LISTEN)
}

/**
 * Whether a bind refused with EADDRINUSE leaves the port to the next backend. whisper-server, sd-server and
 * tts-server open theirs with SO_REUSEPORT alone. For a minute after one closes, Linux refuses the port to a
 * bind without it, such as ours, but not to the next of them.
 */
const freeForBackend = (port: number): boolean => {
  if (process.platform !== "linux") return false
  try {
    const tables = ["/proc/net/tcp", "/proc/net/tcp6"].filter((table) => fs.existsSync(table))
    return onlyClosedConnections(tables.map((table) => fs.readFileSync(table, "latin1")).join("\n"), port)
  } catch {
    return false
  }
}

/** Whether something holds the address: a connection, or a bind that fails with EADDRINUSE. */
export const portBusy = (host: string, port: number): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    const sock = net.connect({ host, port })
    let settled = false
    const timer = setTimeout(() => finish(false), 250)
    const finish = (connected: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sock.destroy()
      if (connected) return resume(Effect.succeed(true))
      // On macOS a bind can succeed beside a wildcard listener, which a connection still reaches;
      // and a bind fails beside a listener a connection did not reach.
      const srv = net.createServer()
      srv.once("error", (e: NodeJS.ErrnoException) =>
        resume(Effect.succeed(e.code === "EADDRINUSE" && !freeForBackend(port)))
      )
      srv.listen({ host, port, exclusive: true }, () => srv.close(() => resume(Effect.succeed(false))))
    }
    sock.once("connect", () => finish(true))
    sock.once("error", () => finish(false))
  })

/**
 * Refuses a port something else holds, before a backend is spawned for it: the child would fail to
 * bind and exit while the other server answered the health probe.
 */
export const checkPortFree = (host: string, port: number): Effect.Effect<void, RuntimeError> =>
  Effect.gen(function* () {
    const deadline = Date.now() + PORT_RELEASE_WAIT_MS
    while (true) {
      if (!(yield* portBusy(host, port))) return
      if (Date.now() > deadline) {
        const pids = listenerPIDs(port)
        const owner = pids.length > 0 ? `another process (pid ${pids[0]})` : "another process"
        return yield* failure(
          `port ${port} on ${host} is already in use by ${owner}, so no backend was started there; stop that process or choose other ports`
        )
      }
      yield* Effect.sleep(50)
    }
  })
