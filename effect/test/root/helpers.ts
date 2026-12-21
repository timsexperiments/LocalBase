// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Shared by the root tests: temporary directories, and effects run with a test's environment. */
import { afterAll } from "bun:test"
import { ConfigProvider, Effect } from "effect"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dirs: Array<string> = []

/** Removes the directories a test file made once it is done; each test file calls it. */
export const cleanUpAfterAll = () =>
  afterAll(() => {
    for (const d of dirs.splice(0)) {
      Bun.spawnSync(["chmod", "-R", "u+rwx", d])
      fs.rmSync(d, { recursive: true, force: true })
    }
  })

/** A fresh directory, as t.TempDir gives (not resolved: on macOS it is under /var, a link). */
export const tempDirRaw = (): string => {
  const d = fs.mkdtempSync(join(tmpdir(), "lb-root-"))
  dirs.push(d)
  return d
}

/** A fresh directory with its symlinks resolved, as filepath.EvalSymlinks(t.TempDir()) gives. */
export const tempDir = (): string => fs.realpathSync(tempDirRaw())

/** A path for a root, resolved as a root's own path is. */
export const tempRoot = (): string => join(tempDir(), "root")

/**
 * The environment the root's effects read. HOME and XDG_RUNTIME_DIR are always temporary, so no
 * test reaches the real default root or the real coordination directory.
 */
export const testEnv: Record<string, string> = {}
export const resetEnv = (env: Record<string, string> = {}) => {
  for (const k of Object.keys(testEnv)) delete testEnv[k]
  Object.assign(testEnv, { HOME: tempDir(), XDG_RUNTIME_DIR: tempDir() }, env)
}
resetEnv()

const provided = <A, E>(e: Effect.Effect<A, E>) =>
  e.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ...testEnv } }))))

/** Runs an effect synchronously, with {@link testEnv}: its success, or its failure as a value. */
export const result = <A, E>(e: Effect.Effect<A, E>) => Effect.runSync(Effect.result(provided(e)))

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

/** Runs an effect that may sleep, with {@link testEnv}. */
export const runAsync = <A, E>(e: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(provided(e))

export const mode = (path: string): number => fs.lstatSync(path).mode & 0o777
export const statMode = (path: string): number => fs.statSync(path).mode & 0o777

/** An error with an errno code, as a failing system call throws. */
export const errnoError = (code: string): Error => Object.assign(new Error(code), { code })
