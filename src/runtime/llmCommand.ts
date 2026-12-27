// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The executable, arguments and health path for the backend that runs an LLM plan. */
import { Effect } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { dirname } from "node:path"
import { errorText } from "../shared/errors.ts"
import { type Access, BACKEND_KEY_VARIABLE, bearerKey } from "./access.ts"
import { ensureBinary } from "./binaries.ts"
import { failure, type RuntimeFailure } from "./errors.ts"
import type { Life } from "./life.ts"
import { darwinArm64, type LLMPlan, planArgs } from "./plan.ts"
import { cpuOnlyBackend, platformName, replaceTemplates, runsHere, type Target, targetTask } from "./target.ts"

export interface LlmCommandSource {
  readonly runtimesDir: string
  /** Overrides managed resolution. */
  readonly binary: string
}

export interface LlmCommand {
  readonly name: string
  readonly bin: string
  readonly args: ReadonlyArray<string>
  readonly health: string
  readonly access: Access
}

const asFailure = (e: unknown): RuntimeFailure =>
  typeof e === "object" && e !== null && "_tag" in e ? (e as RuntimeFailure) : failure(errorText(e))

export const llmCommand = Effect.fnUntraced(function* (
  source: LlmCommandSource,
  life: Life,
  plan: LLMPlan,
  t: Target | undefined
): Effect.fn.Return<LlmCommand, RuntimeFailure, ChildProcessSpawner.ChildProcessSpawner> {
  const arm = darwinArm64()
  const llama = (bin: string, args: ReadonlyArray<string>) => ({
    name: "llama-server",
    bin,
    args,
    health: "/health",
    access: bearerKey("LLAMA_API_KEY")
  })
  if (t === undefined) {
    const bin =
      source.binary !== ""
        ? source.binary
        : yield* life.bound(ensureBinary(source.runtimesDir, "llama-server")).pipe(Effect.mapError(asFailure))
    return llama(bin, planArgs(plan, arm))
  }
  const d = t.backend
  if (!runsHere(d)) return yield* failure(`${d.name} has no build for ${platformName()}`)
  if (d.adapter === "llama-server/v1") {
    const args = planArgs(plan, arm)
    const cpu = cpuOnlyBackend(d)
    if (cpu && (plan.placement === undefined || !plan.placement.args.includes("-ngl"))) args.push("-ngl", "0")
    const custom = d.launch?.command ?? ""
    if (custom !== "") return llama(custom, args)
    if (source.binary === "" && d.runtime === undefined) return yield* failure(`${d.name} has no executable`)
    const bin =
      source.binary !== ""
        ? source.binary
        : yield* life
            .bound(ensureBinary(source.runtimesDir, d.runtime!.executable))
            .pipe(Effect.mapError((e) => failure(`${d.name} is not installed on this device: ${errorText(e)}`)))
    if (d.runtime !== undefined && !d.runtime.managed && source.binary === "" && !cpu) {
      return yield* failure(
        `${d.name} has no managed package for this platform; register a build of it as a custom backend`
      )
    }
    return llama(bin, args)
  }
  if (d.adapter === "process-openai/v1" && d.launch !== undefined) {
    const l = d.launch
    const values = {
      "{model}": plan.modelPath,
      "{model_dir}": dirname(plan.modelPath),
      "{projector}": plan.projectorPath,
      "{host}": plan.host,
      "{port}": String(plan.port),
      "{ctx}": String(plan.ctxSize)
    }
    return {
      name: d.id,
      bin: l.command,
      args: l.args.map((a) => replaceTemplates(a, values)),
      health: l.healthPath === "" ? "/v1/models" : l.healthPath,
      access: bearerKey(BACKEND_KEY_VARIABLE)
    }
  }
  return yield* failure(`${d.name} (adapter ${d.adapter}) does not run ${targetTask(t)} models`)
})
