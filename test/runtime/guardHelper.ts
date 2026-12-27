// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// A stand-in gateway for survivors.test.ts: starts a backend group with its guard, prints the
// backend's pid, then waits to be killed.
import { Effect } from "effect"
import { spawn } from "node:child_process"
import { startGuard } from "../../src/runtime/survivors.ts"

const child = spawn("/bin/sleep", ["120"], { detached: true, stdio: "ignore" })
const pid = child.pid ?? 0
await Effect.runPromise(startGuard(pid))
process.stdout.write(`pid=${pid}\n`)
setInterval(() => {}, 60_000)
