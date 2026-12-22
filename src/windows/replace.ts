// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { renameSync } from "node:fs"
import { randomUUID } from "node:crypto"

// Windows can rename a running image on NTFS, but cannot overwrite it.
// Rollback uses the previous image as the candidate and swaps the two paths.
export function replaceWindows(binary: string, candidate: string, previous: string) {
  const parked = binary + "." + randomUUID() + ".old"
  renameSync(binary, parked)
  try {
    renameSync(candidate, binary)
  } catch (error) {
    renameSync(parked, binary)
    throw error
  }
  try {
    renameSync(parked, previous)
  } catch (error) {
    renameSync(binary, candidate)
    renameSync(parked, binary)
    throw error
  }
}
