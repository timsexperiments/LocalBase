// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Effect } from "effect"
import { statfsSync } from "node:fs"
import { dirname, join } from "node:path"
import { installation } from "../catalog/download.ts"
import { hasCapability, isDecision, isEmbedding, totalArtifactBytes, type Spec } from "../catalog/spec.ts"
import { inputf, type Ctx } from "../cli/cli.ts"
import { ineligible } from "../conf/conf.ts"
import { reserveBytes } from "../memory/controller.ts"
import { GIB } from "../memory/estimate.ts"
import { observedFit } from "../runtime/fit.ts"
import { failedRead } from "./busy.ts"
import { readEnv } from "./readenv.ts"

const chat = (s: Spec) => s.kind === "llm" && s.llmRuntime === undefined
const tasks: Record<string, (s: Spec) => boolean> = {
  chat,
  coding: (s) => chat(s) && hasCapability(s, "tool-calling"),
  embeddings: isEmbedding,
  decisions: isDecision,
  transcription: (s) => s.kind === "stt",
  speech: (s) => s.kind === "tts",
  image: (s) => s.kind === "image" && hasCapability(s, "text-to-image"),
  "image-edit": (s) => s.kind === "image" && hasCapability(s, "image-to-image"),
  video: (s) => s.kind === "video"
}

export const taskOptions = [
  { name: "task", value: "<task>", help: "Read-only plan for " + Object.keys(tasks).join(", ") },
  { name: "model", value: "<id>", help: "Check a specific catalog model for --task" },
  { name: "api", value: "<chat-completions|responses|responses-stateful>", help: "Required API for chat or coding" },
  { name: "max-weights-mb", value: "<MB>", help: "Limit additional model files, excluding runtime downloads" }
]

// The root need not exist yet. Do not create it just to measure free space.
const freeBytes = (path: string): number | null => {
  for (;;) {
    try {
      const stat = statfsSync(path)
      return stat.bavail * stat.bsize
    } catch (e) {
      const parent = dirname(path)
      if ((e as NodeJS.ErrnoException).code !== "ENOENT" || parent === path) return null
      path = parent
    }
  }
}

export const taskPlan = (c: Ctx) =>
  Effect.gen(function* () {
    const task = c.string("task")
    if (!Object.hasOwn(tasks, task)) return yield* inputf("Choose --task " + Object.keys(tasks).join(", "))
    if (c.has("kind")) return yield* inputf("Choose either --task or --kind.")
    const api = c.string("api")
    if (
      c.has("api") &&
      (!["chat", "coding"].includes(task) || !["chat-completions", "responses", "responses-stateful"].includes(api))
    )
      return yield* inputf("--api requires chat or coding and chat-completions, responses or responses-stateful.")
    const max = yield* c.int("max-weights-mb")
    if (max !== undefined && (max < 0 || !Number.isSafeInteger(max * 1_000_000)))
      return yield* inputf("Use a nonnegative whole number of MB.")
    const limit = yield* c.int("vram")
    if (limit !== undefined && limit <= 0) return yield* inputf("vram: must be a positive integer")
    const id = c.string("model")
    if (c.has("model") && !id) return yield* inputf("Provide a model ID.")
    if (api === "responses-stateful") {
      c.info`This gateway supports only stateless Responses. Send full text and function history.`
      return { task, api, status: "unsupported_api", recommendedModelId: null, models: [] }
    }

    if (api === "responses") c.info`Stateless text and function calls only. Client compatibility is unverified.`
    const e = yield* readEnv(c.global.root, true)
    if (id && !e.catalog.byId(id))
      return yield* inputf(
        "Unknown catalog model ID. Check models catalog. For a library import, use its exact ID in your client."
      )
    const topology = e.host.topology()
    const { available, pressure } = yield* e.host.snapshot
    const policy = e.config.systemReserve
    const reserve = reserveBytes({ percent: policy.percent, minimumGB: policy.minimumGb }, topology.systemCapacity)
    const disk = freeBytes(join(e.root.dir, "models"))
    const unchecked = ["backend", "runtime_download", "inference"]
    if (api === "responses") unchecked.push("client_compatibility")
    if (!topology.unified || available < 0) unchecked.push("memory_admission")
    if (disk === null) unchecked.push("disk_space")
    const models = []
    for (const s of e.catalog.all()) {
      if (id && s.modelId !== id) continue
      if (!tasks[task]!(s)) {
        if (id && task === "coding" && chat(s))
          return yield* inputf(
            "This entry does not declare tool calling. Use --task chat and verify tool calls before using it for coding."
          )
        if (id) return yield* inputf("This model does not support the requested task.")
        continue
      }
      const { fit, err } = yield* observedFit(e.store, e.catalog, s, Math.floor(topology.systemCapacity / GIB))
      if (err !== undefined) return yield* Effect.fail(failedRead("reading memory peaks", err))
      const files = yield* installation(s, join(e.root.dir, "models", s.kind))
      const present = files.complete && s.artifacts.length > 0
      const bytes = present
        ? 0
        : s.artifacts.length && s.artifacts.every((a) => a.expectedSizeBytes > 0)
          ? totalArtifactBytes(s) - files.bytes
          : null
      const reasons: string[] = []
      if (!s.artifacts.length || s.artifacts.some((a) => a.expectedSizeBytes <= 0 || !a.sha256))
        reasons.push("missing_integrity_metadata")
      const restriction = ineligible(s, e.config.allowExperimental)
      if (restriction) reasons.push("ineligible")
      if (limit !== undefined && fit.minVramGb > limit) reasons.push("over_vram_limit")
      if (bytes === null && max !== undefined) reasons.push("size_unknown")
      if (bytes !== null && max !== undefined && bytes > max * 1_000_000) reasons.push("over_weight_budget")
      if (bytes !== null && disk !== null && bytes > disk) reasons.push("disk_space")
      // Discrete accelerators have separate pools. A system RAM snapshot cannot predict their placement.
      if (pressure === "critical") reasons.push("critical_memory_pressure")
      if (topology.unified) {
        const needed = fit.minVramGb * GIB
        if (topology.systemCapacity > 0 && needed + reserve > topology.systemCapacity) reasons.push("system_capacity")
        else if (available >= 0 && needed + reserve > available) reasons.push("free_memory")
        if (topology.gpuWorkingSetBytes > 0 && needed > topology.gpuWorkingSetBytes) reasons.push("gpu_working_set")
      }
      models.push({
        modelId: s.modelId,
        kind: s.kind,
        trust: s.trust,
        commercialStatus: s.commercialStatus,
        licenseNotes: s.catch,
        filesPresent: present,
        missingWeightBytes: bytes,
        planningMinimumGiB: fit.minVramGb,
        memorySource: fit.source,
        reasons,
        restriction
      })
    }
    models.sort(
      (a, b) =>
        Number(b.filesPresent) - Number(a.filesPresent) ||
        Number(b.trust === "qualified") - Number(a.trust === "qualified") ||
        (a.missingWeightBytes ?? Infinity) - (b.missingWeightBytes ?? Infinity) ||
        a.modelId.localeCompare(b.modelId)
    )
    const pick = models.find((m) => m.reasons.length === 0)
    if (pick) {
      c.info`First candidate for ${task}: ${pick.modelId}`
      c.info`Additional model files: ${pick.missingWeightBytes === null ? "unknown" : Math.ceil(pick.missingWeightBytes / 1_000_000) + " MB"}. Runtime downloads are separate.`
      c.info`Planning minimum: ${pick.planningMinimumGiB} GiB (${pick.memorySource}). Review the backend and license with models show before installing.`
      c.info`Not checked: ${unchecked.join(", ")}.`
    } else {
      c.info`No candidate for ${task}. Review the limits, available memory and catalog.`
    }
    for (const m of models) if (m.reasons.length) c.info`${m.modelId}: ${m.reasons.join(", ")} ${m.restriction}`
    return {
      task,
      api: api || null,
      status: pick ? "candidate" : "no_match",
      recommendedModelId: pick?.modelId ?? null,
      root: e.root.dir,
      activeModels: e.config.active,
      initialized: e.store !== undefined,
      availableSystemBytes: available < 0 ? null : available,
      systemReserveBytes: reserve,
      pressure,
      unifiedMemory: topology.unified,
      freeDiskBytes: disk,
      unchecked,
      models
    }
  })
