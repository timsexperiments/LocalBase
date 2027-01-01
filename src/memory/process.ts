// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Runs the small host programs memory reads (vm_stat, sysctl, footprint, nvidia-smi, llama-server). */
import { Effect, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

export type Spawner = ChildProcessSpawner.ChildProcessSpawner["Service"]

export interface RunOptions {
  /** The child's whole environment; the gateway's own when not given. */
  readonly env?: Record<string, string | undefined>
  /** stdout and stderr together. */
  readonly combined?: boolean
  /** Also what a program printed that exited with an error. */
  readonly anyExit?: boolean
}

/** The program's output when it ran and exited 0 (or `anyExit`), else undefined. Interrupting it stops the program. */
export const output = (
  spawner: Spawner,
  command: string,
  args: ReadonlyArray<string>,
  options: RunOptions = {}
): Effect.Effect<string | undefined> =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, [...args], {
          ...(options.env !== undefined ? { env: options.env, extendEnv: false } : {}),
          stdin: "ignore",
          // One that ignores the polite signal would otherwise hold up its caller for good.
          forceKillAfter: "1 second",
          ...(options.combined === true ? {} : { stderr: "ignore" })
        })
      )
      const [out, code] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(options.combined === true ? handle.all : handle.stdout)), handle.exitCode],
        { concurrency: 2 }
      )
      return Number(code) === 0 || options.anyExit === true ? out : undefined
    })
  ).pipe(Effect.orElseSucceed(() => undefined))

export const spawner: Effect.Effect<Spawner, never, ChildProcessSpawner.ChildProcessSpawner> = Effect.gen(function* () {
  return yield* ChildProcessSpawner.ChildProcessSpawner
})
