// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * database_lock_test.go's other process: for each line on stdin, asks for what a restore asks for on
 * the database named by argv[2] and prints granted, refused or failed. A process can't see its own
 * locks, so this runs apart from the gateway.
 */
import { Database } from "bun:sqlite"

/** askForTheLock: an exclusive lock on the database, or why not. */
export const askForTheLock = (path: string): string => {
  let db: Database | undefined
  try {
    db = new Database(path, { readwrite: true, create: false })
    db.exec("PRAGMA busy_timeout=0")
    db.exec("PRAGMA locking_mode=EXCLUSIVE")
    try {
      db.exec("BEGIN EXCLUSIVE")
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return msg.includes("locked") || msg.includes("busy") ? "refused" : "failed: " + msg
    }
    return "granted"
  } catch (e) {
    return "failed: " + (e instanceof Error ? e.message : String(e))
  } finally {
    db?.close()
  }
}

if (import.meta.main) {
  const path = process.argv[2] ?? ""
  let buffered = ""
  for await (const chunk of Bun.stdin.stream()) {
    buffered += new TextDecoder().decode(chunk)
    let nl: number
    while ((nl = buffered.indexOf("\n")) >= 0) {
      buffered = buffered.slice(nl + 1)
      process.stdout.write(askForTheLock(path) + "\n")
    }
  }
}
