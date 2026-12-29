// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `models placement`: the CPU/GPU placement of one model on
 * this device. It shows the stored choice, the split a running gateway loaded, and what the next load
 * would do; with options it changes the stored choice, which applies on the next load. Also the
 * placement lines of `models show` (showPlacementLines, machineFitLine).
 */
import { Effect, References, Result } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { installation } from "../catalog/download.ts"
import { type Ctx, inputf } from "../cli/cli.ts"
import { environment, valueOf } from "../conf/environment.ts"
import type { Library } from "../library/library.ts"
import { invalidPlacement, type Placement, placementRequest, storedPlacement } from "../library/placementChange.ts"
import { Controller } from "../memory/controller.ts"
import { formatGiB } from "../meta/labels.ts"
import { struct } from "../shared/json.ts"
import { CUSTOM, DISCRETE, GPU, CPU, PlacementError, planJSON, RESERVE_BYTES } from "../placement/placement.ts"
import type { Request } from "../placement/placement.ts"
import { hostPlacement } from "../runtime/hostPlacement.ts"
import { LLM, llmDeps } from "../runtime/llm.ts"
import { cloneConfig, type Config } from "../store/config.ts"
import { type Cmd, withEnv } from "./common.ts"
import { changeConfig, type Env, memoryGB, storeOf } from "./env.ts"
import { askGateway, refreshGateway } from "./gateway.ts"
import { openLibrary } from "./imports.ts"
import { isObject } from "../shared/guards.ts"

/**
 * An LLM manager over this root that loads nothing, for the placement commands to plan with: this
 * computer's memory less what the configuration keeps for it, and the device's placements. It is
 * closed with the scope, and logs nothing.
 */
export const placementLLM = (e: Env, lib: Library) =>
  Effect.gen(function* () {
    const mem = yield* Controller.make(
      e.host,
      { percent: e.config.systemReserve.percent, minimumGB: e.config.systemReserve.minimumGb },
      false
    )
    const src = yield* hostPlacement({
      ...{ store: e.store, deviceId: lib.deviceId, memory: mem },
      ...{ runtimesDir: e.root.runtimesDir, llamaServer: yield* valueOf(environment.llamaServer) }
    })
    const llm = yield* Effect.acquireRelease(
      LLM.make(
        llmDeps({
          root: e.root.dir,
          modelsDir: e.root.modelsDir("llm"),
          runtimesDir: e.root.runtimesDir,
          store: e.store,
          catalog: e.catalog,
          memory: mem,
          memoryGB: memoryGB(e),
          gate: lib.gate(),
          placement: src
        }),
        e.config
      ),
      (l) => l.close()
    )
    return { llm, mem }
  }).pipe(Effect.provideService(References.MinimumLogLevel, "None"))

/** What a running gateway says of a model's placement. */
interface LivePlacement {
  readonly loading: boolean
  readonly loaded: boolean
  readonly resolved: Record<string, unknown> | null
  readonly pendingNextLoad: boolean
}

/** What the running gateway says; undefined when none runs, or it doesn't say. */
const gatewayPlacement = (e: Env, id: string): Effect.Effect<LivePlacement | undefined> =>
  Effect.map(askGateway(e, "/_localbase/placement-state", { model: [id] }), (v) =>
    v === undefined
      ? undefined
      : {
          loading: v["loading"] === true,
          loaded: v["loaded"] === true,
          resolved: isObject(v["resolved"]) ? v["resolved"] : null,
          pendingNextLoad: v["pendingNextLoad"] === true
        }
  )

/** The JSON `models placement` returns, in its field order. */
interface PlacementState {
  model: string
  requested: Record<string, unknown>
  loaded: boolean
  resolved?: Record<string, unknown>
  next?: Record<string, unknown>
  nextError?: { readonly code: string; readonly message: string }
  pendingNextLoad: boolean
}

const placementStatus = (
  e: Env,
  llm: LLM,
  req: Request,
  id: string,
  live: LivePlacement | undefined
): Effect.Effect<PlacementState> =>
  Effect.gen(function* () {
    const st: PlacementState = {
      model: id,
      requested: {
        mode: req.mode,
        cpuMoeLayers: req.cpuMoeLayers ?? null,
        gpuLayers: req.gpuLayers ?? null,
        contextSize: e.config.ctxSize,
        contextMode: e.config.ctxMode,
        contextScope: "all models"
      },
      loaded: false,
      pendingNextLoad: false
    }
    if (live !== undefined && live.loaded) {
      st.loaded = true
      if (live.resolved !== null) st.resolved = live.resolved
      st.pendingNextLoad = live.pendingNextLoad // the gateway's rule, which counts the context ceiling too
    }
    const plan = yield* Effect.result(llm.previewPlacement(id, req))
    if (Result.isSuccess(plan) && plan.success.placement !== undefined) {
      const next = JSON.parse(JSON.stringify(planJSON(plan.success.placement))) as Record<string, unknown> // A plain copy, so keys print sorted.
      next["contextSize"] = plan.success.ctxSize
      st.next = next
    } else if (Result.isFailure(plan) && plan.failure instanceof PlacementError) {
      st.nextError = { code: plan.failure.code, message: plan.failure.message }
    }
    return st
  }).pipe(Effect.provideService(References.MinimumLogLevel, "None"))

const stateJSON = (st: PlacementState) =>
  struct({
    model: st.model,
    requested: st.requested,
    loaded: st.loaded,
    ...(st.resolved !== undefined ? { resolved: st.resolved } : {}),
    ...(st.next !== undefined ? { next: st.next } : {}),
    ...(st.nextError !== undefined ? { nextError: st.nextError } : {}),
    pendingNextLoad: st.pendingNextLoad
  })

const num = (v: unknown): number => (typeof v === "number" ? Math.trunc(v) : 0)

const modeLabel = (m: string): string =>
  m === GPU ? "GPU only" : m === CPU ? "CPU only" : m === CUSTOM ? "Custom" : "Auto"

/** The human lines: capacity and CPU use only. */
const placementTextLines = (st: PlacementState): Array<string> => {
  const mode = typeof st.requested["mode"] === "string" ? st.requested["mode"] : ""
  const lines = ["Placement", "  Mode:           " + modeLabel(mode)]
  if (st.pendingNextLoad) lines[1] += " (applies on next load)"
  const describe = (label: string, p: Record<string, unknown>) => {
    const note = typeof p["note"] === "string" ? p["note"] : ""
    lines.push("  " + label + note)
    let row = `                  ${num(p["gpuLayers"])} of ${num(p["totalLayers"])} layers on the GPU`
    const n = num(p["cpuMoeLayers"])
    if (n > 0) row += `; experts of layers 0–${n - 1} (${num(p["hostTensors"])} tensors) in system memory`
    const host = num(p["hostBytes"])
    if (host > 0) row += `; ${formatGiB(host)} of system memory`
    lines.push(row)
    if (p["platform"] === DISCRETE) {
      const at = typeof p["plannedAt"] === "string" && p["plannedAt"] !== "" ? " at " + p["plannedAt"] : ""
      lines.push(
        `                  planned${at} against ${formatGiB(num(p["freeVramBytes"]))} of free GPU memory (${formatGiB(RESERVE_BYTES)} kept free)`
      )
    }
  }
  if (st.loaded && st.resolved !== undefined) describe("Loaded now:     ", st.resolved)
  if (st.next !== undefined) describe("Next load:      ", st.next)
  else if (st.nextError !== undefined) lines.push("  Next load:      " + st.nextError.message)
  lines.push(
    `  Context size:   ${String(st.requested["contextSize"])} tokens (${String(st.requested["contextMode"])}; shared by all models)`
  )
  return lines
}

const wholeNumber = (s: string): number | undefined =>
  /^[+-]?\d+$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : undefined

const wholeNumberOption = (c: Ctx, name: string) => {
  if (!c.has(name)) return Effect.succeed(undefined)
  const n = wholeNumber(c.string(name))
  return n === undefined ? Effect.fail(inputf(`--${name} must be a whole number`)) : Effect.succeed(n)
}

/** Saves the placement, and the context size when given, after checking the model can take them. */
const changePlacement = (c: Ctx, e: Env, llm: LLM, id: string, placement: Placement) =>
  Effect.gen(function* () {
    if (c.bool("reset")) {
      yield* storeOf(e).resetPlacement(id, placement.deviceId)
      yield* e.audit.change("placement", "clear", "model", id)
      return
    }
    const cpuMoeLayers = yield* wholeNumberOption(c, "cpu-moe-layers")
    const gpuLayers = yield* wholeNumberOption(c, "gpu-layers")
    const contextSize = yield* wholeNumberOption(c, "context-size")
    const layered = cpuMoeLayers !== undefined || gpuLayers !== undefined
    const stored = (yield* placement.request(id)).mode
    const mode = c.has("mode") ? c.string("mode") : layered ? CUSTOM : stored
    const change = { mode, cpuMoeLayers, gpuLayers, contextSize }
    const invalid = invalidPlacement(change)
    if (invalid !== undefined) return yield* inputf(invalid.message)
    const setContext = (cfg: Config) => {
      if (contextSize === undefined) return
      cfg.ctxSize = contextSize
      cfg.ctxMode = "explicit"
    }
    // The preview sizes the placement at the new context, and nothing is saved if it's refused.
    const sized = cloneConfig(e.config)
    setContext(sized)
    llm.setConfig(sized)
    const placing = c.has("mode") || layered
    if (placing) {
      yield* llm.previewPlacement(id, placementRequest(change)).pipe(
        Effect.provideService(References.MinimumLogLevel, "None"),
        Effect.mapError((err) => (err instanceof PlacementError ? inputf(err.message) : err))
      )
    }
    if (contextSize !== undefined) yield* changeConfig(e, (saved) => Result.succeed(setContext(saved)))
    if (placing) yield* storeOf(e).setPlacement(id, placement.deviceId, { mode, gpuLayers, cpuMoeLayers })
    yield* e.audit.change("placement", "set", "model", id)
    if (contextSize !== undefined) yield* refreshGateway(c, e.root)
  })

const runModelsPlacement = (c: Ctx, e: Env) =>
  Effect.gen(function* () {
    const id = c.args[0] ?? ""
    const s = e.catalog.byId(id)
    if (s === undefined) return yield* inputf(`Unknown model id: ${id}`)
    if (s.kind !== "llm") return yield* inputf(`Placement applies to language models; ${id} is a ${s.kind} model.`)
    const lib = yield* openLibrary(e)
    const { llm } = yield* placementLLM(e, lib)
    const placement = storedPlacement(storeOf(e), lib.deviceId)
    const live = yield* gatewayPlacement(e, id)
    const changing =
      c.has("mode") || c.has("cpu-moe-layers") || c.has("gpu-layers") || c.has("context-size") || c.bool("reset")
    if (changing && live !== undefined && live.loading) {
      return yield* inputf(
        "The model is loading. Change its placement once it has loaded; the change then applies on the next load."
      )
    }
    if (changing) yield* changePlacement(c, e, llm, id, placement)
    const state = yield* placementStatus(e, llm, yield* placement.request(id), id, live)
    for (const l of placementTextLines(state)) c.info`${l}`
    return stateJSON(state)
  })

export const modelsPlacementCommand = (): Cmd => ({
  name: "placement",
  summary: "Show or set where a model runs: GPU, CPU, or split",
  usage: "<modelId>",
  minArgs: 1,
  maxArgs: 1,
  examples: [
    "local-base models placement qwen3.5-9b-q4_k_m",
    "local-base models placement qwen3.5-9b-q4_k_m --mode custom --gpu-layers 20",
    "local-base models placement qwen3.5-9b-q4_k_m --reset"
  ],
  options: [
    {
      name: "mode",
      value: "<auto|gpu|cpu|custom>",
      help: "auto: on the GPU when it fits, otherwise the smallest offload that fits; gpu: GPU only, never offload; cpu: CPU only; custom: the values below"
    },
    {
      name: "cpu-moe-layers",
      value: "<N>",
      help: "custom: keep the expert weights of the first N layers in system memory (models with expert layers, discrete GPUs)"
    },
    { name: "gpu-layers", value: "<N>", help: "custom: this many layers on the GPU, the rest in system memory" },
    { name: "context-size", value: "<tokens>", help: "the shared context size for all models (saved as explicit)" },
    { name: "reset", bool: true, help: "Back to auto" }
  ],
  run: withEnv(runModelsPlacement)
})

/** The Placement block of `models show` (none on any problem: the block is informational). */
export const showPlacementLines = (
  e: Env,
  id: string
): Effect.Effect<ReadonlyArray<string>, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      if (e.store === undefined) return []
      const lib = yield* openLibrary(e)
      const { llm } = yield* placementLLM(e, lib)
      const req = yield* storedPlacement(e.store, lib.deviceId).request(id)
      const st = yield* placementStatus(e, llm, req, id, yield* gatewayPlacement(e, id))
      return ["", ...placementTextLines(st)]
    })
  ).pipe(Effect.catchCause(() => Effect.succeed([])))

/** Whether need fits a computer of capacity with reserve kept for itself. */
export const fitLine = (need: number, capacity: number, reserve: number): string => {
  const left = capacity - reserve - need
  if (left < 0) {
    return `  This machine:   Does not fit: needs ${formatGiB(need)}, ${formatGiB(Math.max(0, capacity - reserve))} of ${formatGiB(capacity)} after keeping ${formatGiB(reserve)} for your computer`
  }
  return `  This machine:   Fits, ${formatGiB(left)} to spare of ${formatGiB(capacity)} after keeping ${formatGiB(reserve)} for your computer`
}

/**
 * The "This machine" line in admission's terms, for a model on disk: the figure its next load is
 * admitted with, against this computer's memory less what is kept for the computer. Beside a
 * next-load refusal, a catalog figure read as a contradiction. undefined when it can't be told.
 */
export const machineFitLine = (
  e: Env,
  id: string
): Effect.Effect<string | undefined, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      if (e.store === undefined) return undefined
      const lib = yield* openLibrary(e)
      const spec = e.catalog.byId(id)
      if (spec === undefined) return undefined
      const { complete } = yield* installation(spec, e.root.modelsDir("llm"))
      if (!complete) return undefined
      const { llm, mem } = yield* placementLLM(e, lib)
      const need = yield* llm.nextLoadBytes(id).pipe(Effect.provideService(References.MinimumLogLevel, "None"))
      if (need === undefined) return undefined
      return fitLine(need, mem.topology().systemCapacity, mem.reserveBytes())
    })
  ).pipe(Effect.catchCause(() => Effect.succeed(undefined)))
