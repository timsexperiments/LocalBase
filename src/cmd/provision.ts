// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Installing catalog models, and `models provision`: one model planned, installed and selected for a task. */
import { Effect, Layer, Logger } from "effect"
import { type Ctx, inputf, ReasonedError } from "../cli/cli.ts"
import { InstallFailed } from "../install/byid.ts"
import type { Event as InstallEvent } from "../install/install.ts"
import { reason as installReason } from "../install/reason.ts"
import { withOperation } from "../lease/lease.ts"
import * as Provision from "../library/provision.ts"
import { planTask, TASKS, UnsuitableModelError } from "../library/taskPlan.ts"
import { GIB } from "../memory/estimate.ts"
import { Manager } from "../service/manager.ts"
import { gatewayLogLayer } from "../obs/Telemetry.ts"
import { probeModel } from "../instance/smoke.ts"
import { verifiedOwnerState } from "../service/status.ts"
import { whileWaiting } from "../shared/waiting.ts"
import type { Cmd } from "./common.ts"
import { type Env, openEnv, save, storeOf } from "./env.ts"
import { refreshGateway } from "./gateway.ts"
import { readEnv } from "./readenv.ts"

/** Prints download progress on a terminal. */
const progressReporter = (c: Ctx): ((ev: InstallEvent) => void) => {
  const tty = process.stderr.isTTY === true
  let last = -1
  return (ev) => {
    if (ev.kind === "download-progress") {
      if (tty && ev.percent !== last) {
        last = ev.percent
        process.stderr.write(`\r   Download progress: ${ev.percent}%`)
        if (ev.downloaded === ev.total) process.stderr.write("\n")
      }
    } else if (ev.kind === "verification-started") {
      c.info`Verifying checksum for ${ev.filename}...`
    } else if (ev.kind === "note") {
      c.error`${ev.note}`
    }
  }
}

/** A failed install with its reason, for --json. */
const withInstallReason = <E>(err: E) =>
  err instanceof InstallFailed ? new ReasonedError({ err: err.error, reason: installReason(err.error) }) : err

const modelRoot = (e: Env): Provision.ModelRoot => ({
  root: e.root,
  store: storeOf(e),
  catalog: e.catalog,
  config: e.config
})

/** The root's event log, so that nothing an install logs lands in a command's output. An install goes on without it. */
const eventLog = (e: Env) =>
  gatewayLogLayer(e.root.logsDir, { eventsToStderr: false, correlate: false }).pipe(Layer.catch(() => Logger.layer([])))

/** Installs one catalog model, showing its progress, and returns its path. */
export const installModel = (c: Ctx, e: Env, id: string) =>
  Provision.installModel(modelRoot(e), id, progressReporter(c)).pipe(
    Effect.provide(eventLog(e)),
    Effect.mapError(withInstallReason)
  )

export const taskOptions = [
  { name: "task", value: "<task>", help: "Read-only plan for " + Object.keys(TASKS).join(", ") },
  { name: "model", value: "<id>", help: "Check a specific catalog model for --task" },
  { name: "api", value: "<chat-completions|responses|responses-stateful>", help: "Required API for chat or coding" },
  { name: "max-weights-mb", value: "<MB>", help: "Limit additional model files, excluding runtime downloads" }
]

const APIS: ReadonlyArray<string> = ["chat-completions", "responses", "responses-stateful"]

const taskRequest = (c: Ctx) =>
  Effect.gen(function* () {
    const task = c.string("task")
    if (!Object.hasOwn(TASKS, task)) return yield* inputf("Choose --task " + Object.keys(TASKS).join(", "))
    if (c.has("kind")) return yield* inputf("Choose either --task or --kind.")
    const api = c.string("api")
    if (c.has("api") && (!["chat", "coding"].includes(task) || !APIS.includes(api)))
      return yield* inputf("--api requires chat or coding and chat-completions, responses or responses-stateful.")
    const maxWeightsMb = yield* c.int("max-weights-mb")
    if (maxWeightsMb !== undefined && (maxWeightsMb < 0 || !Number.isSafeInteger(maxWeightsMb * 1_000_000)))
      return yield* inputf("Use a nonnegative whole number of MB.")
    const vramGb = yield* c.int("vram")
    if (vramGb !== undefined && vramGb <= 0) return yield* inputf("vram: must be a positive integer")
    const modelId = c.string("model")
    if (c.has("model") && !modelId) return yield* inputf("Provide a model ID.")
    return { task, api, modelId, vramGb, maxWeightsMb }
  })

const planningMinimum = (m: {
  readonly planningMinimumGiB: number
  readonly gpuMemoryGiB: number
  readonly memorySource: string
}): string =>
  `Planning minimum: ${m.planningMinimumGiB} GiB${m.gpuMemoryGiB > 0 ? `, plus ${m.gpuMemoryGiB} GiB on the GPU` : ""} (${m.memorySource}).`

/** Plans --task and prints the plan. */
export const taskPlan = (c: Ctx) =>
  Effect.gen(function* () {
    const request = yield* taskRequest(c)
    const { task, api } = request
    if (api === "responses-stateful") {
      c.info`This gateway supports only stateless Responses. Send full text and function history.`
      const none = { recommendedModelId: null, bestModelId: null, bestFreeFirstBytes: null }
      return { task, api, status: "unsupported_api", ...none, models: [] }
    }
    if (api === "responses") c.info`Stateless text and function calls only. Client compatibility is unverified.`
    const plan = yield* planTask(yield* readEnv(c.global.root, true), request).pipe(
      Effect.mapError((err) => (err instanceof UnsuitableModelError ? inputf(err.message) : err))
    )
    const pick = plan.models.find((m) => m.modelId === plan.recommendedModelId)
    const best = plan.models.find((m) => m.modelId === plan.bestModelId)
    if (pick) {
      if (request.modelId) c.info`Candidate for ${task}: ${pick.modelId}`
      else if (best === pick) c.info`Quick start and best for this computer, for ${task}: ${pick.modelId}`
      else c.info`Quick start for ${task}: ${pick.modelId}`
      c.info`Additional model files: ${pick.missingWeightBytes === null ? "unknown" : Math.ceil(pick.missingWeightBytes / 1_000_000) + " MB"}. Runtime downloads are separate.`
      c.info`${planningMinimum(pick)} Backend: ${pick.backendId ?? "known once downloaded"}. Review the license with models show before installing.`
      c.info`Not checked: ${plan.unchecked.join(", ")}.`
    } else {
      const why = plan.waitsForMemory
        ? "Too little memory is free."
        : "None is likely to load within these limits, even with other apps closed."
      c.info`No candidate for ${task}${plan.waitsForMemory ? " right now" : ""}. ${why} See what each model needs with local-base models catalog.`
    }
    if (best) {
      if (best !== pick) {
        const size =
          best.missingWeightBytes === null ? "unknown" : Math.ceil(best.missingWeightBytes / 1_000_000) + " MB"
        c.info`Best for this computer, the largest tested model that fits: ${best.modelId}. Additional model files: ${size}. ${planningMinimum(best)} Review the license with models show before installing.`
      }
      const free = plan.bestFreeFirstBytes ?? 0
      if (free > 0) c.info`Close other apps before you use it: about ${Math.ceil(free / GIB)} GiB more must be free.`
      else if (best.reasons.length) c.info`Close other apps before you use it: memory is short right now.`
    }
    for (const m of new Set([pick, best]))
      if (m?.exceedsGpu)
        c.info`${m.modelId} may need more memory than the GPU has.${m.kind === "llm" ? " Part of it would then run on the CPU, which is slower." : ""}`
    for (const m of plan.models) if (m.reasons.length) c.info`${m.modelId}: ${m.reasons.join(", ")} ${m.restriction}`
    return plan
  })

/** Installs and selects the planned model while the root is leased. */
const provisionPlanned = (c: Ctx, rootDir: string, plan: Provision.Provision) =>
  withOperation(
    rootDir,
    "provision model",
    Effect.gen(function* () {
      const e = yield* openEnv(rootDir, c.stderr)
      const { path, selected } = yield* Provision.provisionModel(modelRoot(e), plan, progressReporter(c)).pipe(
        Effect.provide(eventLog(e))
      )
      yield* e.audit.change("models", "install", "model", plan.modelId)
      yield* save(e, yield* selected)
      yield* e.audit.change("models", "provision", "model", plan.modelId)
      return { e, path }
    })
  ).pipe(
    Effect.mapError((err) => (err instanceof Provision.PlanChangedError ? inputf(err.message) : withInstallReason(err)))
  )

/** Starts the managed gateway if none runs, then sends the model a test request. */
const startAndCheck = (c: Ctx, e: Env, id: string, task: string, api: string | null) =>
  Effect.gen(function* () {
    if ((yield* verifiedOwnerState(e.root)).state !== "active") {
      const manager = yield* Manager.make
      yield* whileWaiting(
        (line) => c.error`${line}`,
        "the service to start",
        Effect.andThen(
          e.audit.serviceChange("started", manager.start(e.root, false, false)),
          manager.waitReady(e.root, 30000)
        )
      )
    }
    return yield* probeModel({ ...e, store: storeOf(e) }, id, task, api)
  })

const CHECKED_TASKS: ReadonlyArray<string> = ["chat", "coding", "embeddings", "decisions"]

const runProvision = (c: Ctx) =>
  Effect.gen(function* () {
    const apply = c.bool("apply")
    const probe = c.bool("start-and-check")
    if (probe && !CHECKED_TASKS.includes(c.string("task")))
      return yield* inputf("--start-and-check supports chat, coding, embeddings and decisions.")
    if (apply && !c.string("model")) return yield* inputf("Preview first, then pin --model <id> with --apply.")
    const plan = yield* Effect.scoped(taskPlan(c))
    const pick = plan.models.find((m) => m.modelId === plan.recommendedModelId)
    if (!pick || !("activeModels" in plan)) {
      if (apply) return yield* inputf("No eligible candidate. Preview without --apply to inspect reasons.")
      return plan
    }
    const id = pick.modelId
    const activate = !c.bool("select-only") && !["decisions", "embeddings"].includes(plan.task)
    const previous = plan.activeModels[pick.kind] ?? null
    if (probe)
      c.info`May start a persistent service, download a runtime and switch the loaded model for a test request.`
    const changes = {
      startAndCheck: probe,
      initialize: !plan.initialized,
      select: id,
      previousDefault: previous,
      nextDefault: activate ? id : previous
    }
    if (activate) c.info`Default for ${pick.kind}: ${previous || "none"} → ${id}`
    else c.info`Select ${id} and preserve defaults.`
    if (!apply) {
      c.info`Preview only. Pin --model ${id} and add --apply to install and verify files.`
      return { ...plan, changes, applied: false }
    }
    const maxWeightsMb = yield* c.int("max-weights-mb")
    const { e, path } = yield* provisionPlanned(c, plan.root, {
      kind: pick.kind,
      modelId: id,
      replacesDefault: activate ? previous : undefined,
      weightBudget: maxWeightsMb === undefined ? undefined : maxWeightsMb * 1_000_000,
      startsService: probe
    })
    c.info`Verified and selected ${id}.`
    yield* refreshGateway(c, e.root)
    if (probe) c.info`Inference check passed: ${yield* startAndCheck(c, e, id, plan.task, plan.api)}`
    return e.audit.withResult({
      changes,
      applied: true,
      path,
      verified: true,
      inferenceChecked: probe,
      root: e.root.dir
    })
  })

export const modelsProvisionCommand = (): Cmd => ({
  name: "provision",
  summary: "Preview or install, verify and select one catalog model for a task",
  options: [
    ...taskOptions,
    {
      name: "start-and-check",
      bool: true,
      help: "Start a managed gateway if needed and test this LLM, potentially switching models and downloading a runtime"
    },
    { name: "vram", value: "<GiB>", help: "Target VRAM ceiling" },
    { name: "apply", bool: true, help: "Install the pinned --model and save its selection" },
    { name: "select-only", bool: true, help: "Preserve the current default" }
  ],
  run: (c) => Effect.scoped(runProvision(c))
})
