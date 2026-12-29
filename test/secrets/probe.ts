// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Opens a store at the moment it is told, in a process of its own, and may stop dead at one of the conversion's steps. */
import { Database } from "bun:sqlite"
import { Effect } from "effect"
import * as Store from "../../src/store/store.ts"

const [path = "", at = "0", stopAt = ""] = process.argv.slice(2)

if (stopAt !== "") {
  // The process ends as a kill would end it: nothing is closed, and nothing after this step happens.
  const stop = () => process.kill(process.pid, "SIGKILL")
  const step = (name: string) => name === stopAt && stop()
  const prepare = Database.prototype.prepare
  let migrating = false
  let sealing = false
  Database.prototype.prepare = function (this: Database, sql: string, ...rest: Array<never>) {
    if (sql.startsWith("UPDATE") && sql.includes("tool_servers")) step("before the last secret")
    if (sql.startsWith("DELETE FROM secret_storage")) sealing = true
    if (sql.startsWith("CREATE TABLE secret_storage")) migrating = true
    if (migrating && !sealing && sql.includes("SELECT id, hf_token")) step("before the first secret")
    if (sealing && sql === "COMMIT") step("before the commit")
    if (sql.startsWith("VACUUM")) step("before the rewrite")
    if (sql.includes("wal_checkpoint")) step("before the checkpoint")
    if (sql.startsWith("INSERT INTO secret_storage")) step("before it is recorded")
    return prepare.call(this, sql, ...rest)
  } as typeof prepare
}

await Bun.sleep(Math.max(0, Number(at) - Date.now()))
const st = await Effect.runPromise(Store.open(path))
const config = await Effect.runPromise(st.loadConfig())
await Effect.runPromise(st.close)
console.log("RESULT " + JSON.stringify([config.hfToken, config.otelHeaders]))
