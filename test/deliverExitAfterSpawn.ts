// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Preloaded into every test run (bunfig.toml). Bun.spawn calls onExit before it returns when the child has
 * already ended. In code the test runner calls directly, Bun 1.4.2 then also runs node:child_process's
 * queued "exit" event and discards the output before the caller can listen, so the caller waits for ever.
 * Outside `bun test` the event waits for the caller, so only tests need this.
 */
type SpawnOptions = Bun.Spawn.OptionsObject<Bun.Spawn.Writable, Bun.Spawn.Readable, Bun.Spawn.Readable>

const spawn = Bun.spawn as (options: SpawnOptions & { cmd: Array<string> }) => Bun.Subprocess

const spawnThenDeliverExit = (
  first: Array<string> | (SpawnOptions & { cmd: Array<string> }),
  second?: SpawnOptions
): Bun.Subprocess => {
  const options = Array.isArray(first) ? { ...second, cmd: first } : first
  const { onExit } = options
  if (onExit === undefined) return spawn(options)
  let returned = false
  try {
    return spawn({
      ...options,
      onExit: (...exit) => {
        if (returned) onExit(...exit)
        else setImmediate(() => onExit(...exit))
      }
    })
  } finally {
    returned = true
  }
}

Bun.spawn = spawnThenDeliverExit as typeof Bun.spawn
