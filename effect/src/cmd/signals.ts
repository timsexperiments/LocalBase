// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * How a stop signal ends a command. BunRuntime.runMain interrupts the main fiber on SIGINT or
 * SIGTERM; a command that Go ends cleanly then (serve once it stopped in order, logs --follow) marks
 * it here, and main.ts exits 0 for an interruption it marked.
 */

let clean = false

/** From now on a stop signal ends this command cleanly (exit 0). */
export const stopsCleanlyOnSignal = (): void => {
  clean = true
}

/** Whether a stop signal ends this command cleanly. */
export const stoppedCleanly = (): boolean => clean
