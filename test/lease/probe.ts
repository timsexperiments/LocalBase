// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Takes and releases one root's lease over and over until it is killed, and says if someone else held it meanwhile. */
import { Effect } from "effect"
import * as fs from "node:fs"
import * as L from "../../src/lease/lease.ts"
import { processStart, stillRuns } from "../../src/runtime/alive.ts"

const [root = "", marker = ""] = process.argv.slice(2)
const me = `${process.pid} ${processStart(process.pid)}`
const holder = (): string => {
  try {
    return fs.readFileSync(marker, "utf8")
  } catch {
    return ""
  }
}
const isOther = (held: string) => {
  const at = held.indexOf(" ")
  return held !== "" && held !== me && stillRuns(Number(held.slice(0, at)), held.slice(at + 1))
}
console.log("ready")
for (;;) {
  const lease = await Effect.runPromise(Effect.result(L.acquireOperation(root, "probe")))
  if (lease._tag === "Failure") {
    console.log(`refused: ${lease.failure.message}`)
    continue
  }
  if (isOther(holder())) console.log("two holders")
  fs.writeFileSync(marker, me)
  await Bun.sleep(Math.random() * 3)
  if (holder() !== me) console.log("two holders")
  fs.rmSync(marker, { force: true })
  await Effect.runPromise(lease.success.release)
  console.log("held")
}
