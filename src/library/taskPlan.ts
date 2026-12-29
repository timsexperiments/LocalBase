// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Which catalog models could do a task on this computer now, and why the others can't. It changes nothing. */
import { Data, Effect } from "effect"
import { statfsSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Catalog } from "../catalog/catalog.ts"
import { installation } from "../catalog/download.ts"
import { doesMoreThan, hasCapability, isDecision, isEmbedding, totalArtifactBytes, type Spec } from "../catalog/spec.ts"
import { ineligible } from "../conf/conf.ts"
import { reserveBytes } from "../memory/controller.ts"
import { type HostProvider, machineMemory } from "../memory/host.ts"
import { type GPUMemory, gpuMemoryNow, plannedGpu } from "../memory/specs.ts"
import { RESERVE_BYTES } from "../placement/placement.ts"
import type { Root } from "../root/root.ts"
import { observedFit } from "../runtime/fit.ts"
import type { Config } from "../store/config.ts"
import { ReadError } from "../store/errors.ts"
import type { Store } from "../store/handle.ts"
import { deviceBackends } from "./deviceBackends.ts"

const chat = (s: Spec) => s.kind === "llm" && s.llmRuntime === undefined
export const TASKS: Readonly<Record<string, (s: Spec) => boolean>> = {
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

/** Two files of the same weights. The catalog lists the one to prefer first, which isn't always the larger. */
const sameWeights = (a: Spec, b: Spec | undefined) =>
  a.family === b?.family && a.version === b.version && a.size === b.size && !doesMoreThan(a, b)

/** The named model can't do the task. */
export class UnsuitableModelError extends Data.TaggedError("UnsuitableModelError")<{ readonly message: string }> {}

export interface TaskRequest {
  readonly task: string
  readonly api: string
  /** One catalog model to check; "" for all of them. */
  readonly modelId: string
  readonly vramGb: number | undefined
  readonly maxWeightsMb: number | undefined
}

export interface TaskRoot {
  readonly root: Root
  readonly store: Store | undefined
  readonly catalog: Catalog
  readonly config: Config
  readonly host: HostProvider
  /** Replaces nvidia-smi (tests). */
  readonly gpus?: ReadonlyArray<GPUMemory>
}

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

/** What closing other apps clears. A model stopped only by these still suits the computer. */
const PASSING: ReadonlyArray<string> = ["free_memory", "critical_memory_pressure"]

/** File size says little about these models, so none is called the best. */
const NO_BEST: ReadonlyArray<string> = ["image"]

export const planTask = (e: TaskRoot, request: TaskRequest) =>
  Effect.gen(function* () {
    const { task, api, modelId: id, vramGb: limit, maxWeightsMb: max } = request
    const suits = TASKS[task]!
    if (id && !e.catalog.byId(id))
      return yield* new UnsuitableModelError({
        message:
          "Unknown catalog model ID. Check models catalog. For a library import, use its exact ID in your client."
      })
    const topology = e.host.topology()
    const gpu = topology.unified ? undefined : plannedGpu(e.gpus ?? (yield* gpuMemoryNow))
    const { available, pressure } = yield* e.host.snapshot
    const policy = e.config.systemReserve
    const reserve = reserveBytes({ percent: policy.percent, minimumGB: policy.minimumGb }, topology.systemCapacity)
    const disk = freeBytes(join(e.root.dir, "models"))
    const unchecked = ["runtime_download", "inference"]
    if (api === "responses") unchecked.push("client_compatibility")
    if (!topology.unified || available < 0) unchecked.push("memory_admission")
    if (disk === null) unchecked.push("disk_space")
    const backendFor = yield* deviceBackends(e.root, e.store)
    const models = []
    // The largest tested model the whole computer can hold, whatever else is open.
    let best: { readonly modelId: string; readonly fileBytes: number; readonly freeFirst: number | null } | undefined
    for (const s of e.catalog.all()) {
      if (id && s.modelId !== id) continue
      if (!suits(s)) {
        if (id && task === "coding" && chat(s))
          return yield* new UnsuitableModelError({
            message:
              "This entry does not declare tool calling. Use --task chat and verify tool calls before using it for coding."
          })
        if (id) return yield* new UnsuitableModelError({ message: "This model does not support the requested task." })
        continue
      }
      const { fit, err } = yield* observedFit(e.store, e.catalog, s, machineMemory(topology))
      if (err !== undefined) return yield* new ReadError({ step: "reading memory peaks", cause: err, kind: "" })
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
      const { backendId, runs, cpuOnly } = yield* backendFor(s)
      if (runs === "no") reasons.push("no_backend")
      if (limit !== undefined && (fit.gpuMemoryGb || fit.minVramGb) > limit) reasons.push("over_vram_limit")
      if (bytes === null && max !== undefined) reasons.push("size_unknown")
      if (bytes !== null && max !== undefined && bytes > max * 1_000_000) reasons.push("over_weight_budget")
      if (bytes !== null && disk !== null && bytes > disk) reasons.push("disk_space")
      // Discrete accelerators have separate pools. A system RAM snapshot cannot predict their placement.
      if (pressure === "critical") reasons.push("critical_memory_pressure")
      // Placement keeps some of the GPU free.
      const exceedsGpu = gpu !== undefined && !cpuOnly && fit.acceleratorBytes + RESERVE_BYTES > gpu.totalBytes
      if (topology.unified) {
        const needed = fit.demandBytes
        if (topology.systemCapacity > 0 && needed + reserve > topology.systemCapacity) reasons.push("system_capacity")
        else if (available >= 0 && needed + reserve > available) reasons.push("free_memory")
        if (topology.gpuWorkingSetBytes > 0 && fit.acceleratorBytes > topology.gpuWorkingSetBytes)
          reasons.push("gpu_working_set")
      }
      const fileBytes = totalArtifactBytes(s)
      if (
        !id &&
        !NO_BEST.includes(task) &&
        s.trust === "qualified" &&
        // A language model can run partly on the CPU. Others need the GPU to hold them.
        (s.kind === "llm" || !exceedsGpu) &&
        reasons.every((reason) => PASSING.includes(reason)) &&
        topology.systemCapacity > 0 &&
        fit.demandBytes + reserve <= topology.systemCapacity &&
        fileBytes > (best?.fileBytes ?? 0) &&
        !sameWeights(s, best && e.catalog.byId(best.modelId))
      ) {
        const freeFirst = available >= 0 ? Math.max(fit.demandBytes + reserve - available, 0) : null
        best = { modelId: s.modelId, fileBytes, freeFirst }
      }
      models.push({
        modelId: s.modelId,
        kind: s.kind,
        backendId: backendId || null,
        trust: s.trust,
        commercialStatus: s.commercialStatus,
        licenseNotes: s.catch,
        filesPresent: present,
        missingWeightBytes: bytes,
        planningMinimumGiB: fit.minVramGb,
        gpuMemoryGiB: fit.gpuMemoryGb,
        /** It is planned to need more than the GPU has. An estimate, so it rules nothing out. */
        exceedsGpu,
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
    const candidates = models.filter((m) => m.reasons.length === 0)
    const smallest = candidates[0]
    const same = smallest && e.catalog.byId(smallest.modelId)
    const pick =
      same === undefined || smallest?.filesPresent
        ? smallest
        : (candidates.find((m) => doesMoreThan(e.catalog.byId(m.modelId)!, same)) ?? smallest)
    if (pick?.backendId === null) unchecked.push("backend")
    return {
      task,
      api: api || null,
      status: pick ? "candidate" : "no_match",
      recommendedModelId: pick?.modelId ?? null,
      bestModelId: best?.modelId ?? null,
      bestFreeFirstBytes: best?.freeFirst ?? null,
      root: e.root.dir,
      activeModels: e.config.active,
      initialized: e.store !== undefined,
      availableSystemBytes: available < 0 ? null : available,
      systemReserveBytes: reserve,
      pressure,
      unifiedMemory: topology.unified,
      gpuMemoryBytes: gpu?.totalBytes ?? null,
      freeDiskBytes: disk,
      unchecked,
      models
    }
  })
