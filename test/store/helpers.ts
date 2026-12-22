// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Shared by the store tests: temporary directories, a test's environment, and a second process. */
import { ConfigProvider, Effect } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import * as Store from "../../src/store/store.ts"
import { tempDir } from "../root/helpers.ts"

export { cleanUpAfterAll, tempDir } from "../root/helpers.ts"

/**
 * The environment the store's effects read. HOME, XDG_CACHE_HOME, XDG_RUNTIME_DIR and TMPDIR are
 * always temporary, so no test reaches the real cache folder, root or coordination directory.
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

/** Runs an effect with {@link testEnv}: its success, or it throws with the failure. */
export const run = <A, E>(e: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(e.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ...testEnv } })))))

/** Runs an effect with {@link testEnv}: its failure, or it throws when it succeeds. */
export const runFailure = async <A, E>(e: Effect.Effect<A, E>): Promise<E> => {
  const r = await run(Effect.result(e))
  if (r._tag === "Success") throw new Error("it succeeded")
  return r.failure
}

export const open = (path: string) => run(Store.open(path))
export const openReadOnly = (path: string) => run(Store.openReadOnlyWith(path, () => {}))
export const close = (st: Store.Store) => run(st.close)

/** A fresh database path in a fresh directory. */
export const newPath = (name = "local-base.db") => join(tempDir(), name)

/** What's in a directory, to the byte. */
export const rootFiles = (dir: string): string =>
  fs
    .readdirSync(dir)
    .map(
      (name) =>
        `${name} ${createHash("sha256")
          .update(fs.readFileSync(join(dir, name)))
          .digest("hex")}`
    )
    .sort()
    .join("\n")

export const exists = (p: string): boolean => fs.existsSync(p)

const PROBE = join(import.meta.dir, "probe.ts")

/** Runs probe.ts in another process, to its end: the text after its "RESULT " line. */
export const inAnotherProcess = (path: string, action = ""): string => {
  const r = Bun.spawnSync(["bun", PROBE, action === "" ? "exclusive" : action, path], {
    env: { ...process.env, ...testEnv },
    stdout: "pipe",
    stderr: "pipe"
  })
  const out = r.stdout.toString()
  const line = out.split("\n").find((l) => l.startsWith("RESULT "))
  if (line === undefined) return `no result: ${out} ${r.stderr.toString()}`
  return line.slice("RESULT ".length)
}

/** What a restore asks for, from a real second process: "granted", or "refused: …". */
export const exclusiveFromAnotherProcess = (path: string) => inAnotherProcess(path, "")

/** A probe left running: it waits on its stdin, which stop closes. */
export interface Held {
  readonly line: string
  readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">
  readonly stop: () => Promise<void>
  readonly kill: () => Promise<void>
}

/** Starts probe.ts with action and args, and waits for its first line starting with marker. */
export const holdInAnotherProcess = async (
  action: string,
  args: ReadonlyArray<string>,
  marker: string,
  env: Record<string, string> = {}
): Promise<Held> => {
  const proc = Bun.spawn(["bun", PROBE, action, ...args], {
    env: { ...process.env, ...testEnv, ...env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe"
  })
  const reader = proc.stdout.getReader()
  let text = ""
  for (;;) {
    const { value, done } = await reader.read()
    if (done) throw new Error(`the other process ended: ${text} ${await new Response(proc.stderr).text()}`)
    text += new TextDecoder().decode(value)
    const line = text.split("\n").find((l) => l.startsWith(marker) || l.startsWith("FAILED"))
    if (line !== undefined) {
      if (line.startsWith("FAILED")) throw new Error(line)
      reader.releaseLock()
      return {
        line,
        proc,
        stop: async () => {
          try {
            await proc.stdin.end()
          } catch {
            // already gone
          }
          await proc.exited
        },
        kill: async () => {
          proc.kill("SIGKILL")
          await proc.exited
        }
      }
    }
  }
}

/** Runs a test on an open store of its own, and closes it. */
export const withStore = (use: (st: Store.Store) => Promise<void>, path?: string) => async () => {
  const st = await open(path ?? newPath())
  try {
    await use(st)
  } finally {
    await close(st)
  }
}

/** The bytes of a database and its -wal, written privately to another path. */
export const copyFile = (from: string, to: string) => fs.writeFileSync(to, fs.readFileSync(from), { mode: 0o600 })

/** A stopped database holding the setting known=stored, in the journal mode asked for. */
export const stoppedDatabase = async (mode: "wal" | "delete" = "wal"): Promise<string> => {
  const path = newPath()
  const st = await open(path)
  await run(st.setSetting("known", "stored"))
  if (mode === "delete") await run(st.sql`PRAGMA journal_mode=DELETE`)
  await close(st)
  return path
}

/** A database as a kill leaves it: known="only in the wal" is only there, beside its -shm or without it. */
export const crashedDatabase = async (withSHM = false): Promise<string> => {
  const live = newPath()
  const st = await open(live)
  await run(st.sql`PRAGMA wal_autocheckpoint=0`)
  await run(st.setSetting("known", "only in the wal"))
  const path = newPath()
  for (const suffix of withSHM ? ["", "-wal", "-shm"] : ["", "-wal"]) copyFile(live + suffix, path + suffix)
  await close(st)
  return path
}

/** The setting known, through a store opened for it. */
export const known = async (path: string, opener = open): Promise<string | undefined> => {
  const st = await opener(path)
  try {
    return await run(st.setting("known"))
  } finally {
    await close(st)
  }
}
