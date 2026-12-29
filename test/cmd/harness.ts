// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The command tests' framework: the real App, in process, writing to buffers.
 *
 *   const box = sandbox()
 *   test("...", async () => {
 *     const cli = await box.root()
 *     await cli.ok("keys create --name laptop")
 *     await cli.refused("already exists", "keys create --name", "laptop")
 *   })
 *
 * A command is split at its spaces; each further argument is passed whole. HOME and LOCALBASE_ROOT point
 * away from the real ones for the whole file, so nothing reaches the user's root or service.
 */
import { BunServices } from "@effect/platform-bun"
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout } from "bun:test"
import { ConfigProvider, Effect } from "effect"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { dirname, join } from "node:path"
import { app } from "../../src/cmd/app.ts"
import { TestHost } from "../../src/cmd/env.ts"
import { GIB } from "../../src/memory/estimate.ts"
import { holds, tryLock } from "../../src/lease/lock.ts"
import { gatewayPaths } from "../../src/root/lock.ts"
import * as Store from "../../src/store/store.ts"
import type { HostProvider, Snapshot } from "../../src/memory/host.ts"
import { cleanupStack, removeDir, tempDir } from "../fixture.ts"

export interface Ran {
  readonly code: number
  /** stdout then stderr. */
  readonly out: string
  readonly stdout: string
  readonly stderr: string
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

/** A writer that keeps what was written. */
export const capture = () => {
  const writer = { text: "", write: (chunk: string): void => void (writer.text += chunk) }
  return writer
}

/** Runs local-base with args; host, when given, is the computer the commands see. */
export const runApp = async (args: ReadonlyArray<string>, host?: HostProvider): Promise<Ran> => {
  const stdout = capture()
  const stderr = capture()
  const code = await run(app({ stdout, stderr }).run(args).pipe(Effect.provideService(TestHost, host)))
  return { code, out: stdout.text + stderr.text, stdout: stdout.text, stderr: stderr.text }
}

const words = (command: string, values: ReadonlyArray<string>) => [
  ...command.split(" ").filter((w) => w !== ""),
  ...values
]

/** A computer of this many GiB, with this much of it free and no NVIDIA GPU. */
export const hostOf = (
  gib: number,
  free = gib,
  unified = true,
  pressure: Snapshot["pressure"] = "normal"
): HostProvider => ({
  topology: () => ({ unified, systemCapacity: gib * GIB, gpuWorkingSetBytes: unified ? gib * GIB : 0 }),
  snapshot: Effect.succeed({ available: free * GIB, pressure }),
  gpus: Effect.succeed([])
})

/** 64 GiB, 48 of it free and no NVIDIA GPU, shaped like this computer otherwise. */
export const roomyHost = (unified = process.platform === "darwin"): HostProvider => ({
  topology: () => ({ unified, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 0 }),
  snapshot: Effect.succeed({ available: 48 * GIB, pressure: "normal" }),
  gpus: Effect.succeed([])
})

/** Runs f on a store opened on the database at path, and closes it. */
export const onStore = <A, E>(path: string, f: (st: Store.Store) => Effect.Effect<A, E>): Promise<A> =>
  run(
    Effect.scoped(
      Effect.flatMap(
        Effect.acquireRelease(Store.open(path), (s) => Effect.ignore(s.close)),
        f
      )
    )
  )

export interface AuditRecord {
  readonly eventName: string
  readonly message: string
  readonly attributes: Record<string, unknown>
}

/** The root's audit records, oldest first. */
export const auditLog = (rootDir: string): Array<AuditRecord> => {
  const file = join(rootDir, "logs", "audit.jsonl")
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const record = JSON.parse(line) as AuditRecord
      return { ...record, attributes: record.attributes ?? {} }
    })
}

/** Commands run on one root. */
export const cliOn = (dir: string, host?: HostProvider) => {
  const db = join(dir, "local-base.db")
  const command = (line: string, ...values: Array<string>) => runApp(["--root", dir, ...words(line, values)], host)
  const exits = async (code: number, want: string, line: string, values: Array<string>) => {
    const r = await command(line, ...values)
    const said = r.out.includes(want) ? "" : `not said: ${want}`
    const shown = r.code === code && said === "" ? "" : r.out.slice(0, 2000)
    expect({ line, values, code: r.code, said, shown }).toEqual({ line, values, code, said: "", shown: "" })
    return r
  }
  return {
    dir,
    db,
    run: command,
    /** The output of a run that must succeed. */
    ok: async (line: string, ...values: Array<string>) => (await exits(0, "", line, values)).out,
    /** The data of a --json run that must succeed. */
    json: async (line: string, ...values: Array<string>) => {
      const r = await exits(0, "", `--json ${line}`, values)
      return JSON.parse(r.stdout.split("\n")[0] ?? "").data
    },
    /** A run refused as bad input (exit 2), saying want. */
    refused: (want: string, line: string, ...values: Array<string>) => exits(2, want, line, values),
    /** A run that fails (exit 1), saying want. */
    fails: (want: string, line: string, ...values: Array<string>) => exits(1, want, line, values),
    /** The same root as another computer sees it. */
    on: (other: HostProvider) => cliOn(dir, other),
    store: <A, E>(f: (st: Store.Store) => Effect.Effect<A, E>) => onStore(db, f),
    audit: () => auditLog(dir),
    /** A file under the root, or undefined. */
    file: (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : undefined)
  }
}
export type Cli = ReturnType<typeof cliOn>

/** A root with the defaults saved, as `configure --defaults --no-create-key` leaves it. */
export const configuredRoot = async (root: string, host?: HostProvider): Promise<string> => {
  await cliOn(root, host).ok("configure --defaults --no-create-key")
  return root
}

/** A server on a free loopback port. */
export const serve = (handler: (req: Request) => Response | Promise<Response>) => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler })
  return { port: server.port ?? 0, url: `http://127.0.0.1:${server.port}`, stop: () => void server.stop(true) }
}

/** Holds the root's gateway lock as a gateway would, for as long as this process runs. */
export const writeOwner = (rootDir: string, port: number, over: Record<string, unknown> = {}) => {
  const { runtime, lock, record } = gatewayPaths(rootDir)
  mkdirSync(runtime, { recursive: true, mode: 0o700 })
  if (!holds(lock) && !tryLock(lock)) throw new Error("the gateway lock is taken")
  const owner = {
    version: 2,
    instanceId: "id",
    root: rootDir,
    rootHash: "hash",
    pid: process.pid,
    startedAt: "2026-01-01T00:00:00Z",
    host: "127.0.0.1",
    port,
    instanceToken: "the-token",
    secrets: 1,
    ...over
  }
  writeFileSync(record, JSON.stringify(owner), { mode: 0o600 })
}

type Route = (req: Request) => unknown

/** A test file's scratch directory, roots, servers and environment, all undone. */
export const sandbox = () => {
  setDefaultTimeout(60_000)
  const dir = tempDir("lb-cmd-")
  const cleanup = cleanupStack()
  const saved = { ...process.env }
  const own = {
    HOME: join(dir, "home"),
    LOCALBASE_ROOT: "",
    XDG_CONFIG_HOME: join(dir, "home", ".config"),
    XDG_CACHE_HOME: join(dir, "home", ".cache"),
    OTEL_SDK_DISABLED: "true"
  }
  const restore = (to: Record<string, string | undefined>) => {
    for (const k of Object.keys(process.env)) if (!(k in to)) delete process.env[k]
    Object.assign(process.env, to)
  }
  let n = 0
  beforeAll(() => restore({ ...saved, ...own }))
  afterEach(async () => {
    await cleanup.run()
    restore({ ...saved, ...own })
  })
  afterAll(() => {
    restore(saved)
    removeDir(dir)
  }, 60_000)
  /** A new path under the scratch directory; its parent exists, it doesn't. */
  const path = (name = "root"): string => {
    const p = join(dir, `${n++}`, name)
    mkdirSync(dirname(p), { recursive: true })
    return p
  }
  /** A server stopped after the test, and the requests it got. */
  const server = (handler: Route) => {
    const asked: Array<string> = []
    const s = serve(async (req) => {
      asked.push(`${req.method} ${new URL(req.url).pathname}`)
      const answer = await handler(req)
      return answer instanceof Response ? answer : Response.json(answer)
    })
    cleanup.add(s.stop)
    return { ...s, asked }
  }
  return {
    dir,
    path,
    server,
    cleanup: cleanup.add,
    /** Stops every server and frees every port now rather than after the test. */
    stopServers: cleanup.run,
    /** Sets environment variables for the rest of the test. */
    env: (vars: Record<string, string>) => void Object.assign(process.env, vars),
    /** A private file with this content. */
    write: (name: string, content: string | Uint8Array): string => {
      const p = path(name)
      writeFileSync(p, content, { mode: 0o600 })
      return p
    },
    /** Commands on the root at this path. */
    cliAt: cliOn,
    /** Commands on a new root that nothing has made yet. */
    noRoot: (host?: HostProvider): Cli => cliOn(path(), host),
    /** Commands on a new configured root. */
    root: async (host?: HostProvider): Promise<Cli> => cliOn(await configuredRoot(path(), host), host),
    /** A gateway that proves itself the root's owner and answers these routes; any other is a 404. */
    gateway: (cli: Cli, routes: Record<string, Route>, identity: Record<string, unknown> = {}) => {
      const s = server((req) => {
        const route = routes[new URL(req.url).pathname]
        if (route !== undefined) return route(req)
        if (new URL(req.url).pathname === "/_localbase/instance") {
          return { instanceId: "id", rootHash: "hash", ...identity }
        }
        return new Response(null, { status: 404 })
      })
      writeOwner(cli.dir, s.port)
      return s
    },
    /** A loopback port held for the rest of the test, so a serve that gets that far fails at the bind. */
    busyPort: async (): Promise<string> => {
      const s = createServer()
      await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve))
      cleanup.add(() => s.close())
      const address = s.address()
      return String(typeof address === "object" && address !== null ? address.port : 0)
    }
  }
}
