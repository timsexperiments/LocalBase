// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Running effects in tests, and what they run against: the environment, a local server, a store. */
import { BunServices } from "@effect/platform-bun"
import { ConfigProvider, Effect, Layer, Result } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { createHash } from "node:crypto"
import { join } from "node:path"
import * as Store from "../src/store/store.ts"
import { afterTest, tempDir } from "./tempDirs.ts"

// Tests reach local servers only: never this computer's proxy, or another Hugging Face than they name.
for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "HF_ENDPOINT", "HF_TOKEN"]) {
  delete process.env[name]
  delete process.env[name.toLowerCase()]
}

const currentEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]]))
  )

let exitNoticeMs = 0

/** Until the test ends, a process that has exited is only known to have after ms, as on a busy computer. */
export const noticeExitsLate = (ms: number) => {
  exitNoticeMs = ms
  afterTest(() => void (exitNoticeMs = 0))
}

const spawner = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.map(ChildProcessSpawner.ChildProcessSpawner, ({ spawn }) =>
    ChildProcessSpawner.make((command) =>
      Effect.map(spawn(command), (child) =>
        ChildProcessSpawner.makeHandle({
          ...child,
          exitStatus: Effect.tap(child.exitStatus, () => (exitNoticeMs > 0 ? Effect.sleep(exitNoticeMs) : Effect.void))
        })
      )
    )
  )
).pipe(Layer.provide(BunServices.layer))

/**
 * Bun's services and the environment as it is now. No logger: what a test makes with these would keep
 * it, over the one a gateway gives.
 */
export const services = Layer.mergeAll(
  BunServices.layer,
  spawner,
  Layer.unwrap(Effect.sync(() => ConfigProvider.layer(ConfigProvider.fromEnv({ env: currentEnv() }))))
)
type Services = Layer.Success<typeof services>

export const run = <A, E>(effect: Effect.Effect<A, E, Services>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(services)))

/** The effect's failure, or undefined when it succeeds. */
export const failureOf = async <A, E>(effect: Effect.Effect<A, E, Services>): Promise<E | undefined> => {
  const result = await run(Effect.result(effect))
  return Result.isFailure(result) ? result.failure : undefined
}

export const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

export const waitFor = async (what: string, met: () => boolean | Promise<boolean>, ms = 10_000) => {
  for (const deadline = Date.now() + ms; !(await met()); await sleep(5)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
  }
}

export type Env = Readonly<Record<string, string | undefined>>

const assignEnv = (env: Env) => {
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

const envNow = (names: ReadonlyArray<string>): Env => Object.fromEntries(names.map((name) => [name, process.env[name]]))

/** Sets environment variables (undefined unsets) until the test ends. */
export const setEnv = (env: Env) => {
  const before = envNow(Object.keys(env))
  assignEnv(env)
  afterTest(() => assignEnv(before))
}

/** Sets environment variables for the duration of fn. */
export const withEnv = async <A>(env: Env, fn: () => Promise<A>): Promise<A> => {
  const before = envNow(Object.keys(env))
  assignEnv(env)
  try {
    return await fn()
  } finally {
    assignEnv(before)
  }
}

/** A loopback server that stops when the test ends. Requests to it never go through a proxy. */
export const serveLocal = (fetch: (request: Request) => Response | Promise<Response>) => {
  setEnv({ NO_PROXY: "127.0.0.1,localhost" })
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch })
  afterTest(() => server.stop(true))
  return { port: server.port!, url: `http://127.0.0.1:${server.port}` }
}

/** A new database that closes when the test ends. */
export const openStore = async (dir = tempDir()) => {
  const store = await Effect.runPromise(Store.open(join(dir, "local-base.db")))
  afterTest(() => Effect.runPromise(Effect.ignore(store.close)))
  return store
}

export const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex")
