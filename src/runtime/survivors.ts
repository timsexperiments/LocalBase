// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Backends a gateway leaves behind. Each backend's process group is recorded under
 * `<root>/runtime/backends`, and a guard stops the group when the gateway dies without stopping it.
 * A later gateway for the same root stops any group the guard missed.
 */
import { windowsListeners } from "../windows/listeners.ts"
import { Effect } from "effect"
import { spawn, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { join } from "node:path"
import { writePrivateAtomic } from "../safefile/safefile.ts"

export interface RootIdentity {
  readonly path: string
  readonly dev: number
  readonly inode: number
}

export interface BackendRecord {
  readonly root: RootIdentity
  readonly runtime: string
  readonly pid: number
  readonly startTime: string
  readonly exe: string
  readonly port: number
}

/** The root as a real path plus its device and inode: a copied or moved root is a different one. */
export const identifyRoot = (root: string): RootIdentity | undefined => {
  try {
    const path = fs.realpathSync(root)
    const st = fs.statSync(path)
    return { path, dev: st.dev, inode: st.ino }
  } catch {
    return undefined
  }
}

export const backendRecordsDir = (root: string): string => join(root, "runtime", "backends")

const run = (cmd: string, args: ReadonlyArray<string>): string | undefined => {
  const r = spawnSync(cmd, args, { timeout: 2000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
  return r.status === 0 ? r.stdout : undefined
}

/** A process's group and start time from /proc: minimal Linux installs have no ps. The start counts from boot. */
export const linuxStat = (pid: number): { readonly group: number; readonly start: string } | undefined => {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8")
    // The name, in parentheses, can hold spaces and parentheses of its own.
    const afterName = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
    return { group: Number(afterName[2]), start: `${boot} ${afterName[19]}` }
  } catch {
    return undefined
  }
}

/** The process's start time and executable, from /proc on Linux and ps elsewhere. */
export const processIdentity = (pid: number): { readonly start: string; readonly exe: string } | undefined => {
  if (process.platform === "linux") {
    const start = linuxStat(pid)?.start
    try {
      return start === undefined ? undefined : { start, exe: fs.readlinkSync(`/proc/${pid}/exe`) }
    } catch {
      return undefined
    }
  }
  const start = run("ps", ["-o", "lstart=", "-p", String(pid)])?.trim() ?? ""
  if (start === "") return undefined
  const exe = run("ps", ["-o", "comm=", "-p", String(pid)])?.trim() ?? ""
  return exe === "" ? undefined : { start, exe }
}

/** The command line of a process, or undefined if this system doesn't say. */
export const processCommand = (pid: number): string | undefined => {
  if (process.platform === "win32") return undefined
  if (process.platform !== "linux") return run("ps", ["-ww", "-o", "args=", "-p", String(pid)])?.trim()
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim() || undefined
  } catch {
    return undefined
  }
}

const signalOK = (target: number, signal: NodeJS.Signals | 0): boolean => {
  try {
    process.kill(target, signal)
    return true
  } catch (e) {
    return e instanceof Error && "code" in e && e.code === "EPERM"
  }
}

/** Some process has the pid (EPERM counts). */
export const pidExists = (pid: number): boolean => signalOK(pid, 0)

export const groupAlive = (pgid: number): boolean => signalOK(-pgid, 0)

const quietKill = (target: number, signal: NodeJS.Signals) => {
  try {
    process.kill(target, signal)
  } catch {
    // gone already
  }
}

/**
 * Records the backend so a later gateway can stop it. The record goes when the process is done.
 * Without a root nothing is recorded.
 */
export const recordBackend = Effect.fnUntraced(function* (
  root: string,
  runtime: string,
  port: number,
  pid: number,
  done: Effect.Effect<unknown>
) {
  // Windows jobs are tied to the gateway handle and die with it. Never replay a PID on Windows.
  if (root === "" || process.platform === "win32") return
  const identity = processIdentity(pid)
  const id = identifyRoot(root)
  if (identity === undefined || id === undefined) {
    yield* Effect.logWarning("Could not read a backend's identity, so a later start cannot clean it up.").pipe(
      Effect.annotateLogs({ event: "runtime.record-failed", runtime, pid })
    )
    return
  }
  const rec: BackendRecord = { root: id, runtime, pid, startTime: identity.start, exe: identity.exe, port }
  const dir = backendRecordsDir(root)
  const path = join(dir, `${runtime}-${pid}.json`)
  const written = yield* Effect.try(() => fs.mkdirSync(dir, { recursive: true, mode: 0o700 })).pipe(
    Effect.andThen(writePrivateAtomic(path, JSON.stringify(rec))),
    Effect.result
  )
  if (written._tag === "Failure") {
    yield* Effect.logWarning("Could not record a backend, so a later start cannot clean it up.").pipe(
      Effect.annotateLogs({ event: "runtime.record-failed", runtime, pid, error: String(written.failure) })
    )
    return
  }
  yield* done.pipe(
    Effect.andThen(Effect.sync(() => fs.rmSync(path, { force: true }))),
    Effect.ignore,
    Effect.forkDetach
  )
})

const SWEEP_GRACE_MS = 5000

/**
 * Stops the group of a recorded backend still running. A pid that now names another program is
 * left alone, and so is its group.
 */
export const sweepOne = Effect.fnUntraced(function* (rec: BackendRecord) {
  let identity = processIdentity(rec.pid)
  if (identity !== undefined && (identity.start !== rec.startTime || identity.exe !== rec.exe)) return false
  if (identity === undefined && pidExists(rec.pid)) return false
  if (identity === undefined && !groupAlive(rec.pid)) return false
  quietKill(-rec.pid, "SIGTERM")
  for (const deadline = Date.now() + SWEEP_GRACE_MS; identity !== undefined && Date.now() < deadline;) {
    yield* Effect.sleep(50)
    identity = processIdentity(rec.pid)
  }
  quietKill(-rec.pid, "SIGKILL")
  for (const deadline = Date.now() + SWEEP_GRACE_MS; groupAlive(rec.pid) && Date.now() < deadline;) {
    yield* Effect.sleep(20)
  }
  return true
})

const isRecord = (v: unknown): v is BackendRecord => {
  if (typeof v !== "object" || v === null) return false
  const r = v as Partial<BackendRecord>
  return (
    typeof r.pid === "number" &&
    typeof r.runtime === "string" &&
    typeof r.startTime === "string" &&
    typeof r.exe === "string" &&
    typeof r.root === "object" &&
    r.root !== null
  )
}

/** Stops the backends an earlier gateway for this root left running; how many. */
export const sweepBackends = Effect.fnUntraced(function* (root: string) {
  if (process.platform === "win32") return 0
  const dir = backendRecordsDir(root)
  let names: Array<string>
  try {
    names = fs.readdirSync(dir)
  } catch {
    return 0
  }
  const here = identifyRoot(root)
  if (here === undefined) {
    yield* Effect.logWarning(
      "Could not identify this root, so backends left by an earlier gateway were not stopped."
    ).pipe(Effect.annotateLogs({ event: "runtime.sweep-skipped", root }))
    return 0
  }
  let stopped = 0
  for (const name of names) {
    const path = join(dir, name)
    let text: string
    try {
      text = fs.readFileSync(path, "utf8")
    } catch {
      continue
    }
    let rec: unknown
    try {
      rec = JSON.parse(text)
    } catch {
      rec = undefined
    }
    if (
      !isRecord(rec) ||
      rec.pid <= 1 ||
      rec.root.path !== here.path ||
      rec.root.dev !== here.dev ||
      rec.root.inode !== here.inode
    ) {
      yield* Effect.logWarning(
        "Left a backend record alone: it does not belong to this root, as in a copied or moved root."
      ).pipe(Effect.annotateLogs({ event: "runtime.record-ignored", path }))
      continue
    }
    if (yield* sweepOne(rec)) {
      stopped++
      yield* Effect.logWarning("Stopped a backend left running by an earlier gateway.").pipe(
        Effect.annotateLogs({ event: "runtime.survivor-stopped", runtime: rec.runtime, pid: rec.pid, port: rec.port })
      )
    }
    fs.rmSync(path, { force: true })
  }
  return stopped
})

/**
 * The guard waits on a pipe only the gateway holds. When the gateway is gone, however it went, the
 * read ends and the guard sends the backend's group TERM, waits up to 5 s, then KILL. A Bun child
 * cannot join another process group, so the guard leads its own and names the backend's.
 */
const GUARD_SCRIPT = `trap '' TERM INT HUP
read -r _
kill -TERM -"$1" 2>/dev/null
i=0
while [ $i -lt 5 ]; do
  sleep 1
  kill -0 -"$1" 2>/dev/null || exit 0
  i=$((i+1))
done
kill -KILL -"$1" 2>/dev/null`

export interface Guard {
  readonly pid: number
  /** Stops the guard without it touching the group (a stop the gateway makes itself). */
  readonly end: () => void
}

/** Starts the guard for the group `pgid`, or undefined (and a warning) when it couldn't start. */
export const startGuard = Effect.fnUntraced(function* (pgid: number) {
  const started = yield* Effect.try(() => {
    const child = spawn("/bin/sh", ["-c", GUARD_SCRIPT, "guard", String(pgid)], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"]
    })
    if (child.pid === undefined) throw new Error("no pid")
    child.unref()
    const stdin = child.stdin
    if (stdin !== null && "unref" in stdin && typeof stdin.unref === "function") stdin.unref()
    const pid = child.pid
    return {
      pid,
      end: () => {
        quietKill(pid, "SIGKILL")
        child.stdin?.destroy()
      }
    } satisfies Guard
  }).pipe(Effect.result)
  if (started._tag === "Failure") {
    yield* Effect.logWarning("Could not start a backend's guard.").pipe(
      Effect.annotateLogs({ event: "runtime.guard-failed", error: String(started.failure) })
    )
    return undefined
  }
  return started.success
})

/** Linux ss may report several processes sharing the same listening socket. */
export const ssListenerPIDs = (output: string): ReadonlyArray<number> => [
  ...new Set(Array.from(output.matchAll(/,pid=(\d+),fd=\d+\)/g), (m) => Number(m[1])))
]

/** Ask only about the local backend port. Minimal Linux installs often omit lsof. */
export const listenerPIDs = (port: number): ReadonlyArray<number> => {
  if (process.platform === "win32") return windowsListeners(port)
  if (process.platform === "linux" && !fs.existsSync(lsofPath())) {
    const ss = Bun.which("ss")
    if (ss) return ssListenerPIDs(run(ss, ["-H", "-ltnp", "sport", "=", ":" + port]) ?? "")
    return []
  }
  const out = run(lsofPath(), ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"])
  if (out === undefined) return []
  return out
    .split(/\s+/)
    .filter((f) => /^\d+$/.test(f))
    .map(Number)
}

export const lsofPath = (): string => Bun.which("lsof") ?? "/usr/sbin/lsof"
