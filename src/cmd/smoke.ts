// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `smoke`: checks that the running gateway serves real inference. */
import { Effect } from "effect"
import { type Ctx, inputf } from "../cli/cli.ts"
import { smoke, stepLabel } from "../instance/smoke.ts"
import { isObject } from "../shared/guards.ts"
import { type Cmd, withEnv } from "./common.ts"
import { type Env, storeOf } from "./env.ts"

const DEFAULT_TIMEOUT_SECONDS = 300

export const smokeCommand = (): Cmd => ({
  name: "smoke",
  summary: "Check that a running gateway serves real inference",
  examples: ["local-base smoke", "local-base smoke --json --switch-to qwen3.5-4b-q4_k_m"],
  options: [
    { name: "switch-to", value: "<model>", help: "Also switch to this LLM and back; interrupts other clients" },
    { name: "timeout", value: "<seconds>", help: "Per-request timeout, including model loads (default 300)" }
  ],
  exitCodeFor: (data) => (isObject(data) && data["passed"] === false ? 1 : 0),
  run: (c) => Effect.flatMap(timeoutSeconds(c), (seconds) => withEnv((c, e) => runSmoke(c, e, seconds))(c))
})

const timeoutSeconds = (c: Ctx) =>
  Effect.gen(function* () {
    const bad = inputf("timeout: must be a positive integer")
    const seconds = (yield* c.int("timeout").pipe(Effect.mapError(() => bad))) ?? DEFAULT_TIMEOUT_SECONDS
    return seconds > 0 ? seconds : yield* bad
  })

const runSmoke = (c: Ctx, e: Env, seconds: number) =>
  Effect.gen(function* () {
    const switchTo = c.string("switch-to")
    if (switchTo !== "" && e.catalog.byId(switchTo)?.kind !== "llm") {
      return yield* inputf(`Unknown LLM model id: ${switchTo}`)
    }
    const report = yield* smoke(
      { ...e, store: storeOf(e) },
      {
        switchTo: switchTo === "" ? undefined : switchTo,
        timeoutMs: seconds * 1000,
        onStep: (step) => {
          if (step.ok) c.info`PASS ${stepLabel(step)}: ${step.detail} (${step.durationMs} ms)`
          else c.error`FAIL ${stepLabel(step)}: ${step.detail}`
        }
      }
    )
    if (report.passed) c.info`Smoke check passed.`
    else c.error`Smoke check failed: ${report.failure}`
    return report
  })
