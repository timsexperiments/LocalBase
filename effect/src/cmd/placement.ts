// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `models placement` (cmd/localbase/placement.go, DESIGN §20): the CPU/GPU placement of one model on
 * this device. It shows the stored choice, the split a running gateway loaded, and what the next load
 * would do; with options it changes the stored choice, which applies on the next load. Also the
 * placement lines of `models show` (showPlacementLines, machineFitLine).
 */
import { Effect, References, Result } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { installation } from "../catalog/download.ts"
import { inputf } from "../cli/cli.ts"
import * as instance from "../instance/instance.ts"
import type { Library } from "../library/library.ts"
import { Controller } from "../memory/controller.ts"
import { formatGB } from "../meta/labels.ts"
import { goStruct } from "../obs/json.ts"
import { CUSTOM, DISCRETE, GPU, CPU, PlacementError, planJSON, RESERVE_BYTES } from "../placement/placement.ts"
import type { Request } from "../placement/placement.ts"
import { hostPlacement } from "../runtime/hostPlacement.ts"
import { LLM, llmDeps } from "../runtime/llm.ts"
import { cloneConfig } from "../store/config.ts"
import type { Store } from "../store/handle.ts"
import { type Cmd } from "./common.ts"
import { type Env, memoryGB, openEnv, save, storeOf } from "./env.ts"
import { openLibrary } from "./imports.ts"

/** The stored choice for this device as Go's HostPlacement.Request reads it: unset layers stay unset. */
export const storedRequest = (st: Store | undefined, id: string, deviceId: string): Effect.Effect<Request> =>
  st === undefined
    ? Effect.succeed({ mode: "auto" })
    : Effect.map(Effect.result(st.placement(id, deviceId)), (r) => {
        const p = Result.isSuccess(r) ? r.success : undefined
        if (p === undefined) return { mode: "auto" }
        return {
          mode: p.mode,
          ...(p.cpuMoeLayers !== undefined ? { cpuMoeLayers: p.cpuMoeLayers } : {}),
          ...(p.gpuLayers !== undefined ? { gpuLayers: p.gpuLayers } : {})
        }
      })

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
    const src = yield* hostPlacement({ store: e.store, deviceId: lib.deviceId, memory: mem })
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

/** What a running gateway says of a model's placement (Go's livePlacement). */
interface LivePlacement {
  readonly loading: boolean
  readonly loaded: boolean
  readonly resolved: Record<string, unknown> | null
  readonly pendingNextLoad: boolean
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** Asks a running gateway, with its instance token (Go's gatewayPlacement); undefined on any problem. */
export const gatewayPlacement = (e: Env, id: string): Effect.Effect<LivePlacement | undefined> =>
  Effect.gen(function* () {
    const { client } = yield* instance.dial(e.root)
    if (client === undefined) return undefined
    // The id is a query value, which the client encodes: an id with &, a space or a control byte can't
    // break the URL.
    const a = yield* Effect.result(client.get("/_localbase/placement-state", { model: [id] }, { timeoutMs: 2000 }))
    if (Result.isFailure(a) || a.success.status !== 200) return undefined
    let v: unknown
    try {
      v = a.success.decode()
    } catch {
      return undefined
    }
    if (!isObject(v)) return undefined
    return {
      loading: v["loading"] === true,
      loaded: v["loaded"] === true,
      resolved: isObject(v["resolved"]) ? v["resolved"] : null,
      pendingNextLoad: v["pendingNextLoad"] === true
    }
  }).pipe(Effect.catchCause(() => Effect.succeed(undefined)))

/** The JSON `models placement` returns (Go's placementState), in its field order. */
export interface PlacementState {
  auditWritten?: boolean
  auditError?: string
  model: string
  requested: Record<string, unknown>
  loaded: boolean
  resolved?: Record<string, unknown>
  next?: Record<string, unknown>
  nextError?: { readonly code: string; readonly message: string }
  pendingNextLoad: boolean
}

export const placementStatus = (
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
      const next = JSON.parse(JSON.stringify(planJSON(plan.success.placement))) as Record<string, unknown> // a decoded object, as Go's map
      next["contextSize"] = plan.success.ctxSize
      st.next = next
    } else if (Result.isFailure(plan) && plan.failure instanceof PlacementError) {
      st.nextError = { code: plan.failure.code, message: plan.failure.message }
    }
    return st
  }).pipe(Effect.provideService(References.MinimumLogLevel, "None"))

/** A PlacementState as Go's encoding/json writes the struct: the embedded outcome first. */
const stateJSON = (st: PlacementState) =>
  goStruct({
    ...(st.auditWritten !== undefined ? { auditWritten: st.auditWritten } : {}),
    ...(st.auditError !== undefined ? { auditError: st.auditError } : {}),
    model: st.model,
    requested: st.requested,
    loaded: st.loaded,
    ...(st.resolved !== undefined ? { resolved: st.resolved } : {}),
    ...(st.next !== undefined ? { next: st.next } : {}),
    ...(st.nextError !== undefined ? { nextError: st.nextError } : {}),
    pendingNextLoad: st.pendingNextLoad
  })

const num = (v: unknown): number => (typeof v === "number" ? Math.trunc(v) : 0)

export const modeLabel = (m: string): string =>
  m === GPU ? "GPU only" : m === CPU ? "CPU only" : m === CUSTOM ? "Custom" : "Auto"

/** The human lines: capacity and CPU use only. */
export const placementTextLines = (st: PlacementState): Array<string> => {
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
    if (host > 0) row += `; ${formatGB(host)} of system memory`
    lines.push(row)
    if (p["platform"] === DISCRETE) {
      const at = typeof p["plannedAt"] === "string" && p["plannedAt"] !== "" ? " at " + p["plannedAt"] : ""
      lines.push(
        `                  planned${at} against ${formatGB(num(p["freeVramBytes"]))} of free GPU memory (${formatGB(RESERVE_BYTES)} kept free)`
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

/** strconv.Atoi: an optional sign and decimal digits, in int64. */
const atoi = (s: string): number | undefined =>
  /^[+-]?\d+$/.test(s) && BigInt(s) >= -(2n ** 63n) && BigInt(s) <= 2n ** 63n - 1n ? Number(s) + 0 : undefined

const runModelsPlacement = (c: Parameters<NonNullable<Cmd["run"]>>[0]) =>
  Effect.scoped(
    Effect.gen(function* () {
      const e = yield* openEnv(c.global.root, c.stderr)
      const id = c.args[0] ?? ""
      const s = e.catalog.byId(id)
      if (s === undefined) return yield* inputf(`Unknown model id: ${id}`)
      if (s.kind !== "llm") return yield* inputf(`Placement applies to language models; ${id} is a ${s.kind} model.`)
      const lib = yield* openLibrary(e)
      const { llm } = yield* placementLLM(e, lib)
      const live = yield* gatewayPlacement(e, id)
      const changing =
        c.has("mode") || c.has("cpu-moe-layers") || c.has("gpu-layers") || c.has("context-size") || c.bool("reset")
      if (changing && live !== undefined && live.loading) {
        return yield* inputf(
          "The model is loading. Change its placement once it has loaded; the change then applies on the next load."
        )
      }
      const st = storeOf(e)
      if (c.bool("reset")) {
        yield* st.resetPlacement(id, lib.deviceId)
        yield* e.audit.change("placement", "clear", "model", id)
      } else if (changing) {
        const cur = yield* storedRequest(e.store, id, lib.deviceId)
        let mode = c.has("mode") ? c.string("mode") : cur.mode
        const intOpt = (name: string) => {
          if (!c.has(name)) return Effect.succeed(undefined)
          const n = atoi(c.string(name))
          return n === undefined ? Effect.fail(inputf(`--${name} must be a whole number`)) : Effect.succeed(n)
        }
        const cpuMoeLayers = yield* intOpt("cpu-moe-layers")
        const gpuLayers = yield* intOpt("gpu-layers")
        if ((cpuMoeLayers !== undefined || gpuLayers !== undefined) && mode !== CUSTOM) {
          if (c.has("mode")) return yield* inputf("--cpu-moe-layers and --gpu-layers apply to --mode custom only.")
          mode = CUSTOM
        }
        const req: Request = {
          mode,
          ...(cpuMoeLayers !== undefined ? { cpuMoeLayers } : {}),
          ...(gpuLayers !== undefined ? { gpuLayers } : {})
        }
        // Checked first, then saved: a refused placement saves its context size no more than its mode.
        let sized: typeof e.config | undefined
        if (c.has("context-size")) {
          const n = atoi(c.string("context-size"))
          if (n === undefined || n < 256) return yield* inputf("--context-size must be at least 256 tokens")
          sized = cloneConfig(e.config)
          sized.ctxSize = n
          sized.ctxMode = "explicit"
          llm.setConfig(sized) // the preview sizes the placement at the new context
        }
        const placing = c.has("mode") || cpuMoeLayers !== undefined || gpuLayers !== undefined
        if (placing) {
          const previewed = yield* Effect.result(
            llm.previewPlacement(id, req).pipe(Effect.provideService(References.MinimumLogLevel, "None"))
          )
          if (Result.isFailure(previewed)) {
            if (sized !== undefined) llm.setConfig(e.config)
            if (previewed.failure instanceof PlacementError) return yield* inputf(previewed.failure.message)
            return yield* Effect.fail(previewed.failure)
          }
        }
        if (sized !== undefined) {
          const saved = yield* Effect.result(save(e, sized))
          if (Result.isFailure(saved)) {
            llm.setConfig(e.config)
            return yield* Effect.fail(saved.failure)
          }
        }
        if (placing) yield* st.setPlacement(id, lib.deviceId, { mode: req.mode, gpuLayers, cpuMoeLayers })
        yield* e.audit.change("placement", "set", "model", id)
      }
      const state = yield* placementStatus(e, llm, yield* storedRequest(e.store, id, lib.deviceId), id, live)
      Object.assign(state, e.audit.outcome())
      for (const l of placementTextLines(state)) c.info`${l}`
      return stateJSON(state)
    })
  )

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
  run: runModelsPlacement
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
      const req = yield* storedRequest(e.store, id, lib.deviceId)
      const st = yield* placementStatus(e, llm, req, id, yield* gatewayPlacement(e, id))
      return ["", ...placementTextLines(st)]
    })
  ).pipe(Effect.catchCause(() => Effect.succeed([])))

/** Whether need fits a computer of capacity with reserve kept for itself. */
export const fitLine = (need: number, capacity: number, reserve: number): string => {
  const left = capacity - reserve - need
  if (left < 0) {
    return `  This machine:   Does not fit: needs ${formatGB(need)}, ${formatGB(Math.max(0, capacity - reserve))} of ${formatGB(capacity)} after keeping ${formatGB(reserve)} for your computer`
  }
  return `  This machine:   Fits, ${formatGB(left)} to spare of ${formatGB(capacity)} after keeping ${formatGB(reserve)} for your computer`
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
