// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Run by the proxy tests in a process of its own, with HTTP_PROXY set from the start, as Go re-runs
 * its test binary: proves the owner of the root in argv[2], reads its health and readiness, and dials
 * it and makes one call. Prints "RESULT " and what each said, as JSON.
 */
import { Effect } from "effect"
import { dial } from "../../src/instance/instance.ts"
import { healthURL } from "../../src/root/lock.ts"
import { Root } from "../../src/root/root.ts"
import { answersReady, readHealth, verifiedOwnerState } from "../../src/service/status.ts"

const r = new Root(process.argv[2] ?? "")
const out = await Effect.runPromise(
  Effect.gen(function* () {
    const v = yield* verifiedOwnerState(r)
    const health = v.owner !== undefined ? yield* readHealth(v.owner) : undefined
    const ready = v.owner !== undefined ? yield* answersReady(healthURL(v.owner)) : false
    const d = yield* dial(r)
    const call = d.client !== undefined ? yield* Effect.result(d.client.get("/through-the-client")) : undefined
    return {
      state: v.state,
      detail: v.detail,
      health: health !== undefined,
      ready,
      called: call !== undefined && call._tag === "Success" ? call.success.status : String(call)
    }
  })
)
console.log("RESULT " + JSON.stringify(out))
