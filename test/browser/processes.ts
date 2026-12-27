// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Child processes that never outlive the run which started them. */
import { type ChildProcess, spawn } from "node:child_process"
import { closeSync, openSync, readFileSync } from "node:fs"
import { createServer } from "node:net"

/**
 * Reads process group ids until its input closes, which also happens when the run is killed with
 * SIGKILL. Then it stops those groups, and anything still running from the run's own bin directory:
 * a gateway starts its backends in groups of their own.
 */
const WATCHER = `
trap '' HUP INT TERM
groups=
while read -r group; do groups="$groups $group"; done
for group in $groups; do kill -TERM "-$group" 2>/dev/null; done
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  alive=
  for group in $groups; do kill -0 "-$group" 2>/dev/null && alive=1; done
  [ -z "$alive" ] && break
  sleep 0.5
done
for group in $groups; do kill -KILL "-$group" 2>/dev/null; done
ps -A -o pid=,command= | while read -r pid command; do
  case $command in "$1"/*) kill -KILL "$pid" 2>/dev/null ;; esac
done
`

export interface Processes {
  /** Starts a command in a process group of its own, writing its output to logPath. Returns once the watcher knows of it. */
  readonly start: (command: string, args: ReadonlyArray<string>, options: StartOptions) => Promise<ChildProcess>
  /** Stops every process and returns once they are gone. */
  readonly stop: () => Promise<void>
}

export interface StartOptions {
  readonly logPath: string
  readonly env?: Record<string, string>
}

/** binDir holds the executables only this run uses. */
export const watchedProcesses = (binDir: string): Processes => {
  // A node:child_process pipe says a write is done before it is sent, and a killed run would lose it.
  const watcher = Bun.spawn(["/bin/sh", "-c", WATCHER, "watcher", binDir], {
    detached: true,
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore"
  })
  return {
    start: async (command, args, { logPath, env }) => {
      const log = openSync(logPath, "a", 0o600)
      const child = spawn(command, [...args], { detached: true, stdio: ["ignore", log, log], ...(env ? { env } : {}) })
      closeSync(log)
      child.on("error", () => {})
      if (child.pid !== undefined) {
        watcher.stdin.write(`${child.pid}\n`)
        await watcher.stdin.flush()
      }
      return child
    },
    stop: async () => {
      await watcher.stdin.end()
      await watcher.exited
    }
  }
}

export const hasExited = (child: ChildProcess) =>
  child.pid === undefined || child.exitCode !== null || child.signalCode !== null

/** Polls url until it answers 200; fails when child exits first or 60 s pass. */
export const waitUntilServing = async (url: string, child: ChildProcess, logPath: string) => {
  const failed = (why: string) => new Error(`${why}; ${logPath} ends:\n${readFileSync(logPath, "utf8").slice(-2000)}`)
  for (const deadline = Date.now() + 60_000; Date.now() < deadline; await Bun.sleep(50)) {
    const answer = await fetch(url, { signal: AbortSignal.timeout(2000) }).catch(() => undefined)
    if (answer?.status === 200) return
    if (hasExited(child)) throw failed(`${child.spawnfile} exited before it answered`)
  }
  throw failed(`${url} did not answer in 60 s`)
}

const isFree = (port: number) =>
  new Promise<boolean>((done) => {
    const server = createServer()
    server.once("error", () => done(false))
    server.listen(port, "127.0.0.1", () => server.close(() => done(true)))
  })

/** Hands out free loopback ports from LOCALBASE_TEST_PORTS (low-high), each at most once. */
export const portBlock = (range = process.env.LOCALBASE_TEST_PORTS ?? "25000-25499") => {
  const [low, high] = range.split("-").map(Number)
  if (!low || !high || high < low) throw new Error(`LOCALBASE_TEST_PORTS is low-high, not ${range}`)
  const size = high - low + 1
  const start = Math.floor(Math.random() * size)
  let tried = 0
  return async () => {
    while (tried < size) {
      const port = low + ((start + tried++) % size)
      if (await isFree(port)) return port
    }
    throw new Error(`no free port in ${range}`)
  }
}
