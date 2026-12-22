// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Shared by the root, store and backup tests: temporary directories, and effects run with a test's environment. */
import { afterAll } from "bun:test"
import { ConfigProvider, Effect } from "effect"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import * as R from "../../src/root/root.ts"

const dirs: Array<string> = []

/** Removes the directories a test file made once it is done; each test file calls it. */
export const cleanUpAfterAll = () =>
  afterAll(() => {
    for (const d of dirs.splice(0)) {
      Bun.spawnSync(["chmod", "-R", "u+rwx", d])
      fs.rmSync(d, { recursive: true, force: true })
    }
  })

/** A fresh directory (not resolved: on macOS it is under /var, a link). */
export const tempDirRaw = (): string => {
  const d = fs.mkdtempSync(join(tmpdir(), "lb-root-"))
  dirs.push(d)
  return d
}

/** A fresh directory with its symlinks resolved. */
export const tempDir = (): string => fs.realpathSync(tempDirRaw())

/** A path for a root, resolved as a root's own path is. */
export const tempRoot = (): string => join(tempDir(), "root")

/**
 * The environment a test's effects read. HOME, XDG_CACHE_HOME, XDG_RUNTIME_DIR and TMPDIR are always
 * temporary, so no test reaches the real cache folder, default root or coordination directory.
 */
export const testEnv: Record<string, string> = {}
export const resetEnv = (env: Record<string, string> = {}) => {
  for (const k of Object.keys(testEnv)) delete testEnv[k]
  Object.assign(
    testEnv,
    { HOME: tempDir(), XDG_CACHE_HOME: tempDir(), XDG_RUNTIME_DIR: tempDir(), TMPDIR: tempDir() },
    env
  )
}
resetEnv()

const provided = <A, E>(e: Effect.Effect<A, E>) =>
  e.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ...testEnv } }))))

/** Runs an effect with {@link testEnv}: its success, or it throws with the failure. */
export const run = <A, E>(e: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(provided(e))

const result = <A, E>(e: Effect.Effect<A, E>) => Effect.runSync(Effect.result(provided(e)))

export const ok = <A, E>(e: Effect.Effect<A, E>): A => {
  const r = result(e)
  if (r._tag === "Failure") throw new Error(`failed: ${String(r.failure)}`)
  return r.success
}

export const fail = <A, E>(e: Effect.Effect<A, E>): E => {
  const r = result(e)
  if (r._tag === "Success") throw new Error("succeeded")
  return r.failure
}

/** The failure of an effect, or undefined when it succeeds. */
export const failure = <A, E>(e: Effect.Effect<A, E>): E | undefined => {
  const r = result(e)
  return r._tag === "Failure" ? r.failure : undefined
}

/** A new root's directory. */
export const newRoot = (): string => ok(R.init(tempRoot())).dir

/** Writes a file with exactly this mode, whatever the umask, and gives its path. */
export const plant = (path: string, mode = 0o600, body = "{}"): string => {
  fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  fs.writeFileSync(path, body)
  fs.chmodSync(path, mode)
  return path
}

export const mode = (path: string): number => fs.lstatSync(path).mode & 0o777
