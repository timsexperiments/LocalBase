// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The other process that the lock tests need. bun probe.ts <action> <args…>
 *
 * hold <lock>            take a lock, start a child that outlives this process, and hold it through clean-ups of memory
 * try <lock>             say whether it is free
 * loop <root> <marker>   take and release one root's lease until killed, and say if another held it meanwhile
 */
import { Effect } from "effect"
import * as fs from "node:fs"
import * as L from "../../src/lease/lease.ts"
import { tryLock } from "../../src/lease/lock.ts"

const [action, path = "", marker = ""] = process.argv.slice(2)

if (action === "try") console.log(tryLock(path) ? "free" : "taken")
else if (action === "hold") {
  const taken = tryLock(path)
  const child = Bun.spawn(["sleep", "600"], { stdio: ["ignore", "ignore", "ignore"], detached: true })
  child.unref()
  for (let i = 0; i < 20; i++) {
    Bun.gc(true)
    await Bun.sleep(1)
  }
  console.log(taken ? `held ${child.pid}` : "taken")
  setInterval(() => Bun.gc(true), 50)
} else {
  for (let n = 0; ; n++) {
    // Long enough for the slowest computer: only a lock that stays behind makes it wait this long.
    const lease = await Effect.runPromise(Effect.result(L.acquireOperationWith(path, "probe", { wait: 60_000 })))
    if (lease._tag === "Failure") {
      console.log(`refused: ${lease.failure.message}`)
      continue
    }
    const me = `${process.pid} ${n}`
    fs.writeFileSync(marker, me)
    await Bun.sleep(Math.random() * 3)
    if (fs.readFileSync(marker, "utf8") !== me) console.log("two holders")
    await Effect.runPromise(lease.success.release)
    console.log("held")
  }
}
