// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The command tests' runApp (cmd/localbase/models_status_test.go): the real App, in process, writing
 * to buffers, with an optional fixed host in its Context (roomyHost). Every test names its own root
 * with --root under a temporary directory; HOME and LOCALBASE_ROOT point away from the real ones for
 * the whole file, so nothing reaches the user's root or service.
 */
import { BunServices } from "@effect/platform-bun"
import { afterAll, beforeAll } from "bun:test"
import { ConfigProvider, Effect } from "effect"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { app } from "../../src/cmd/app.ts"
import { TestHost } from "../../src/cmd/env.ts"
import { GIB } from "../../src/memory/estimate.ts"
import type { HostProvider } from "../../src/memory/host.ts"

class Buffer {
  text = ""
  write(chunk: string): void {
    this.text += chunk
  }
}

export interface Ran {
  readonly code: number
  /** stdout then stderr, as Go's runApp joins them. */
  readonly out: string
  readonly stdout: string
  readonly stderr: string
}

/** Runs local-base with args; host, when given, is the computer the commands see. */
export const runApp = async (args: ReadonlyArray<string>, host?: HostProvider): Promise<Ran> => {
  const stdout = new Buffer()
  const stderr = new Buffer()
  const run = app({ stdout, stderr }).run(args)
  const code = await Effect.runPromise(
    run.pipe(
      Effect.provideService(TestHost, host),
      // The environment as it is now: the default provider reads it once per process.
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv()),
      Effect.provide(BunServices.layer)
    )
  )
  return { code, out: stdout.text + stderr.text, stdout: stdout.text, stderr: stderr.text }
}

/** Go's roomyHost: 64 GiB, 48 of it free, shaped like this computer otherwise. */
export const roomyHost = (unified = process.platform === "darwin"): HostProvider => ({
  topology: () => ({ unified, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 0 }),
  snapshot: Effect.succeed({ available: 48 * GIB, pressure: "normal" })
})

/**
 * A scratch directory for the file's tests, with HOME and LOCALBASE_ROOT moved into it (and put
 * back after): t.TempDir and t.Setenv("LOCALBASE_ROOT", "").
 */
export const sandbox = () => {
  let dir = ""
  const saved: Record<string, string | undefined> = {}
  const names = ["HOME", "LOCALBASE_ROOT", "XDG_CONFIG_HOME", "OTEL_SDK_DISABLED"]
  let n = 0
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "lb-cmd-")))
    for (const k of names) saved[k] = process.env[k]
    process.env["HOME"] = join(dir, "home")
    process.env["LOCALBASE_ROOT"] = ""
    process.env["XDG_CONFIG_HOME"] = join(dir, "home", ".config")
    process.env["OTEL_SDK_DISABLED"] = "true"
  })
  afterAll(() => {
    for (const k of names) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    /** A new path under the scratch directory, not yet made. */
    path: (name = "root"): string => join(dir, `${n++}`, name),
    get dir(): string {
      return dir
    }
  }
}

/** A root with the defaults saved, as `configure --defaults --no-create-key` leaves it. */
export const configuredRoot = async (root: string, host?: HostProvider): Promise<string> => {
  const r = await runApp(["--root", root, "configure", "--defaults", "--no-create-key"], host)
  if (r.code !== 0) throw new Error(`configure: ${r.out}`)
  return root
}

/** Go's busyPort: a loopback port the test holds, so a serve that gets that far fails at the bind. */
export const busyPort = async (): Promise<{ readonly port: string; readonly close: () => void }> => {
  const server: Server = createServer()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : 0
  return { port: String(port), close: () => server.close() }
}

/**
 * Runs an Effect as the commands run: Bun's services, and the environment as it is now (the default
 * ConfigProvider reads it once per process, and each test file moves HOME).
 */
export const run = <A, E>(eff: Effect.Effect<A, E, BunServices.BunServices>): Promise<A> =>
  Effect.runPromise(
    eff.pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv()),
      Effect.provide(BunServices.layer)
    )
  )
