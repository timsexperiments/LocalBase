// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The chat runtime: llama-server, or the backend chosen for a model, serving several requests at
 * once. The supervisor runs its lifecycle; this plans and places a load, and picks the default model.
 */
import { Effect, Result, type Scope } from "effect"
import { existsSync } from "node:fs"
import { basename } from "node:path"
import { installation } from "../catalog/download.ts"
import { isDecision, isEmbedding, name as specName, primary, type Spec } from "../catalog/spec.ts"
import type { AdmissionPreview } from "../memory/controller.ts"
import { type Demand, GIB, launchShape } from "../memory/estimate.ts"
import type { GPUPool } from "../memory/gpupool.ts"
import { type Device, DISCRETE, PlacementError, type Request as PlacementRequest } from "../placement/placement.ts"
import { errorText } from "../shared/errors.ts"
import { type Config, defaultLlmList } from "../store/config.ts"
import type { Store } from "../store/handle.ts"
import type { ToolSubject } from "../store/records.ts"
import { toSpec } from "../models/toSpec.ts"
import { probeLlamaServer } from "./capabilities.ts"
import { DefaultChooser, type DefaultChoice, NOT_INSTALLED } from "./defaultModel.ts"
import { failure, ModelNotFoundError, NotInstalledError, type RuntimeFailure } from "./errors.ts"
import { logAdmissionRejected, logFewerSlots, logSmallerLoad } from "./events.ts"
import { onPlannedGpu } from "./gpuPin.ts"
import { Life } from "./life.ts"
import { installEngine, llmCommand } from "./llmCommand.ts"
import { applyPlacement, verifyPlacement } from "./llmPlacement.ts"
import { LlmPlanner } from "./llmPlan.ts"
import { chooseLoad } from "./loadSize.ts"
import type { LLMPlan } from "./plan.ts"
import { DEFAULT_STARTUP_BUDGET_MS, LARGE_STARTUP_BUDGET_MS } from "./process.ts"
import {
  ensureInstalled,
  gpus,
  type LoadDetails,
  makeSupervisor,
  type Resident,
  type RuntimeDeps,
  type RuntimeKind,
  type Snapshot,
  type SpareTime,
  switchPreflight
} from "./supervisor.ts"
import { type Target, targetTask } from "./target.ts"
import { checkTools, heldBytes } from "./toolCheck.ts"

export type { DefaultChoice } from "./defaultModel.ts"

const LARGE_STARTUP_WEIGHTS = 10 * GIB
/** How often, at most, a model loaded small is restarted at its usual size. */
const RESTART_INTERVAL_MS = 5 * 60_000
/** What must stay free beyond the reserve for that, and how much more must be free than at a try that failed. */
const RESTART_MARGIN = GIB
/** How long a failed try asks for that, doubled with each further one up to the longest. */
const FAILED_TRY_MS = 60 * 60_000
const LONGEST_FAILED_TRY_MS = 24 * FAILED_TRY_MS

/** Where a load's placement inputs come from. */
export interface PlacementSource {
  /** The stored choice for a model on this device. */
  request(modelId: string): Effect.Effect<PlacementRequest>
  /** This machine and the target backend now. */
  device(t: Target | undefined): Effect.Effect<Device>
}

export type StoreReads = Pick<Store, "observedPeaks" | "placement">

/** Without a gate every model runs on the managed llama-server. */
export interface LLMDeps extends RuntimeDeps {
  root: string
  /** Store reads for a gateway whose database is `query_only`, which has no `store`. */
  reads?: StoreReads | undefined
  memoryGB: number
  ctxOverride: number
  /** Replaces the active model's file (serve --llm-model-file). */
  modelFileOverride: string
  portOverride: number
  /** Overrides managed resolution (tests use a fake backend). */
  binary: string
  /** Runs before a switch computes admission. */
  beforeSwitch?: Effect.Effect<void> | undefined
  placement?: PlacementSource | undefined
  /** Admits a discrete placement's GPU bytes on the GPU planned for. */
  gpuPool?: GPUPool | undefined
}

export const llmDeps = (d: Pick<LLMDeps, "catalog" | "memory"> & Partial<LLMDeps>): LLMDeps => ({
  root: "",
  modelsDir: "",
  runtimesDir: "",
  store: undefined,
  memoryGB: 0,
  ctxOverride: 0,
  modelFileOverride: "",
  portOverride: 0,
  queueCapacity: 0,
  queueTimeoutMs: 0,
  binary: "",
  hooks: {},
  ...d
})

interface LlmDetails extends LoadDetails {
  readonly spec: Spec | undefined
  readonly plan: LLMPlan
}

/** The active model plus the selected ones, in order. */
export const configuredIds = (cfg: Config, kind: string): Array<string> =>
  [...new Set([cfg.active[kind] ?? "", ...(cfg.selected[kind] ?? [])])].filter((id) => id !== "")

const padDemand = (d: Demand, margin: number): Demand => {
  const pad = Math.max(margin, Math.trunc(d.unifiedBytes / 10))
  return {
    ...d,
    unifiedBytes: d.unifiedBytes + pad,
    hostBytes: d.hostBytes + pad,
    acceleratorBytes: d.acceleratorBytes + pad
  }
}

const makeLLM = Effect.fnUntraced(function* (d: LLMDeps, initial: Config) {
  let cfg = initial
  const planner = new LlmPlanner(d, {
    config: () => cfg,
    device: (t) => (d.placement === undefined ? Effect.undefined : d.placement.device(t))
  })

  /** A chat-capable LLM, not a decision or embedding model. Imported models count as chat. */
  const isChat = (id: string): boolean => {
    const s = d.catalog.byId(id)
    return s === undefined || (s.kind === "llm" && !isDecision(s) && !isEmbedding(s))
  }

  /** Resolves the model through the gate, until the life ends. */
  const resolveTarget = (life: Life, modelId: string) => {
    type Answer = { readonly target: Target | undefined; readonly err: RuntimeFailure | undefined }
    if (d.gate === undefined) return Effect.succeed<Answer>({ target: undefined, err: undefined })
    return life.bound(d.gate(modelId)).pipe(
      Effect.map((a): Answer => ({ target: a.target, err: a.missing })),
      Effect.catch((err: RuntimeFailure) => Effect.succeed<Answer>({ target: undefined, err }))
    )
  }

  const targetInQuestion = (modelId: string) => resolveTarget(new Life(), modelId)

  // ---- placement ---------------------------------------------------------------------------

  const placeWith = (
    modelId: string,
    plan: LLMPlan,
    t: Target | undefined,
    request: PlacementRequest
  ): Effect.Effect<void, PlacementError> =>
    d.placement === undefined
      ? Effect.void
      : applyPlacement({
          modelId,
          plan,
          request,
          spec: planner.specFor(modelId, t),
          device: d.placement.device(t),
          admittedBytes: Effect.map(planner.demandFor(modelId, plan, t), (demand) => d.memory.projected(demand))
        })

  const place = (modelId: string, plan: LLMPlan, t: Target | undefined): Effect.Effect<void, PlacementError> =>
    d.placement === undefined
      ? Effect.void
      : Effect.flatMap(d.placement.request(modelId), (request) => placeWith(modelId, plan, t, request))

  /** A discrete placement also reserves its GPU bytes on that GPU while it loads. */
  const admitGpu = (modelId: string, plan: LLMPlan, name: string): Effect.Effect<void, RuntimeFailure, Scope.Scope> => {
    const p = plan.placement
    if (d.gpuPool === undefined || p === undefined || p.platform !== DISCRETE || p.gpuLayers <= 0) return Effect.void
    const context = [
      ["model_id", modelId],
      ["placement_mode", p.mode]
    ] as const
    return Effect.asVoid(
      Effect.acquireRelease(
        d.gpuPool
          .admit("llm", p.gpuBytes)
          .pipe(Effect.tapError((refused) => logAdmissionRejected("llm", refused, context, name))),
        (reservation) => Effect.sync(() => reservation.release())
      )
    )
  }

  // ---- loading -----------------------------------------------------------------------------

  /** The load a request for a model gets with the memory there is now. */
  const chosenLoad = Effect.fnUntraced(function* <E>(
    modelId: string,
    target: Target | undefined,
    ready: (plan: LLMPlan) => Effect.Effect<void, E>
  ) {
    const sized = Effect.fnUntraced(function* (plan: LLMPlan) {
      yield* ready(plan)
      return { plan, demand: yield* planner.demandFor(modelId, plan, target) }
    })
    const full = yield* planner.plan(modelId, target)
    const smaller = planner
      .reductions(full, target)
      .map((reduction) => Effect.flatMap(planner.plan(modelId, target, reduction), sized))
    return yield* chooseLoad(d, "llm", [sized(full), ...smaller])
  })

  const prepare = Effect.fnUntraced(function* (
    life: Life,
    modelId: string,
    current: () => Resident<LlmDetails> | undefined,
    key: string
  ) {
    if (d.beforeSwitch !== undefined) yield* d.beforeSwitch
    // A catalog model's install check (and its consent error) comes first, then the selection.
    const cataloged = d.catalog.byId(modelId) !== undefined
    if (cataloged) yield* ensureInstalled(d, life, modelId)
    const { target, err } = yield* resolveTarget(life, modelId)
    if (err !== undefined) return yield* Effect.fail(err)
    if (target === undefined && !cataloged) yield* ensureInstalled(d, life, modelId)
    if ((yield* gpus(d)).length > 0) yield* installEngine(d, life, target)
    // Placed once per load and kept with it: it does not follow free VRAM.
    const { plan, demand } = yield* chosenLoad(modelId, target, (p) => place(modelId, p, target))
    const intoReserve = d.memory.mayTakeReserve(demand)
    const resident = current()
    const running = resident?.modelId
    // Another key asks for another backend, which this one must not answer for.
    const grows = resident !== undefined && resident === growing?.resident && key === growing.key
    // Memory may have gone since the request was looked at.
    const available = grows && !plan.reduced ? yield* roomToGrow(modelId) : undefined
    const keepsCurrent = grows && available === undefined
    if (keepsCurrent) growing = undefined
    const { asked, slots } = plan.parallel
    // Only a chat model becomes the active LLM: a decision or embedding request must not make the
    // next default a model that rejects chat.
    const activates = d.activate !== undefined && target?.imported !== true && isChat(modelId)
    return {
      demand,
      details: { spec: planner.specFor(modelId, target), target, plan },
      replaces: running ?? "",
      preflight: running === undefined ? undefined : switchPreflight(running, modelId),
      beforeStop: Effect.sync(() => {
        if (available === undefined) return
        lastRestart = Date.now()
        attempt = { modelId, available, at: lastRestart, tries: attempt?.modelId === modelId ? attempt.tries + 1 : 1 }
      }),
      keepsCurrent,
      afterStart: Effect.gen(function* () {
        growing = undefined
        if (!plan.reduced || attempt?.modelId !== modelId) attempt = undefined
        if (plan.reduced) yield* d.memory.noteLoaded("llm")
        if (plan.reduced || intoReserve) yield* logSmallerLoad("llm", modelId, plan.ctxSize, demand, intoReserve)
        if (asked !== undefined) yield* logFewerSlots(modelId, asked, slots, plan.ctxSize)
        if (activates) yield* d.activate!("llm", modelId)
      })
    }
  })

  /** What a running chat model's tool calls would be recorded under, while they haven't been seen. */
  const unproven = new WeakMap<Resident<LlmDetails>, ToolSubject>()

  /** Records what the engine reports, then finds out in spare time whether the model really calls tools. */
  const examine = Effect.fnUntraced(function* (
    store: Store,
    resident: Resident<LlmDetails>,
    spec: Spec,
    spare: SpareTime
  ) {
    const report = yield* probe(store, resident, spec)
    // Another file in its place is not the one the hash is of.
    if (report === undefined || isDecision(spec) || isEmbedding(spec) || d.modelFileOverride !== "") return
    const { target, plan } = resident.load.details
    const subject: ToolSubject = {
      modelId: report.modelId,
      artifactSha256: report.artifactSha256,
      engine: `${target?.backend.id ?? "llama-server"} ${report.buildInfo}`,
      template: report.template
    }
    if (Result.isFailure(yield* Effect.result(store.forgetOtherToolChecks(subject)))) return
    unproven.set(resident, subject)
    // The catalog says it shouldn't be used with tools, which one call of a simple one doesn't refute.
    if (d.catalog.effectiveUnsupported(spec).some((u) => u.id === "tool-calling")) return
    const { geometry, kvType, promptCacheMiB } = plan
    if (geometry === undefined) return
    const fits = (tokens: number, tries: number) =>
      heldBytes(geometry, kvType, { tokens, tries, requests: resident.served }) <= promptCacheMiB * 2 ** 20
    yield* checkTools(store, resident, subject, spare, fits)
  })

  /** Notes that the running model called a tool for someone, which settles that it can. */
  const usedTools = (modelId: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      const resident = lifecycle.resident()
      const subject = resident?.modelId === modelId ? unproven.get(resident) : undefined
      if (resident === undefined || subject === undefined || d.store === undefined) return Effect.void
      unproven.delete(resident)
      return Effect.catch(d.store.recordToolsWork(subject), (e) => d.store!.writeFailed("tool-check", e))
    })

  // ---- going back to the usual load --------------------------------------------------------

  /** Part of the selection key: a new number restarts the model, which then gets the size there is room for. */
  let restarts = 0
  let lastRestart = 0
  /** The model loaded small that a request is about to restart, and that request's key. */
  let growing: { readonly resident: Resident<LlmDetails>; readonly key: string } | undefined
  /** The last restart at the usual size and how many there were, until that load works: what was available before it. */
  let attempt:
    { readonly modelId: string; readonly available: number; readonly at: number; readonly tries: number } | undefined

  /** Whether a try that failed still speaks against another one with this much available. */
  const failedLately = (modelId: string, available: number): boolean => {
    if (attempt?.modelId !== modelId || available >= attempt.available + RESTART_MARGIN) return false
    return Date.now() - attempt.at < Math.min(LONGEST_FAILED_TRY_MS, FAILED_TRY_MS * 2 ** (attempt.tries - 1))
  }

  /**
   * What is available beside this model, when its usual load fits once it has stopped, with room to spare and nothing
   * else stopped.
   */
  const roomToGrow = (modelId: string): Effect.Effect<number | undefined> =>
    Effect.gen(function* () {
      const target = yield* switchTarget(modelId, true)
      const full = yield* planner.plan(modelId, target)
      const demand = yield* planner.demandFor(modelId, full, target)
      const available = yield* d.memory.checkRegrowth(padDemand(demand, RESTART_MARGIN), "llm")
      if (failedLately(modelId, available)) return undefined
      yield* place(modelId, full, target)
      return available
    }).pipe(Effect.orElseSucceed(() => undefined))

  const keyWith = (key: string) => (restarts === 0 ? key : `${key}|${restarts}`)

  /** Marks the idle model for a restart when it was loaded small, was started for this key, and has room to grow. */
  const growIfRoom = Effect.fnUntraced(function* (modelId: string, key: string) {
    const small = () => {
      const resident = lifecycle.resident()
      const marked = resident === growing?.resident
      const may = !marked && Date.now() - lastRestart >= RESTART_INTERVAL_MS && !lifecycle.busy()
      const same = resident?.modelId === modelId && resident.key === keyWith(key)
      return may && same && resident.load.details.plan.reduced ? resident : undefined
    }
    const resident = small()
    // Another request may have come first.
    if (resident === undefined || (yield* roomToGrow(modelId)) === undefined || small() !== resident) return
    restarts++
    growing = { resident, key: keyWith(key) }
  })

  const kind: RuntimeKind<LlmDetails> = {
    runtime: "llm",
    rootDir: d.root,
    selectionKey: Effect.fnUntraced(function* (modelId) {
      const key = yield* d.selectionKey?.(modelId) ?? Effect.succeed("")
      yield* growIfRoom(modelId, key)
      return keyWith(key)
    }),
    slots: ({ plan }) => plan.parallel.slots,
    prepare,
    command: Effect.fnUntraced(function* (life, { modelId, details: { plan, target } }) {
      if (!existsSync(plan.modelPath)) {
        return yield* failure(`model file ${basename(plan.modelPath)} is not installed`)
      }
      const command = yield* llmCommand(d, life, plan, target)
      return yield* onPlannedGpu(yield* gpus(d), target, (plan.placement?.gpuLayers ?? 0) > 0, {
        ...command,
        host: plan.host,
        port: plan.port,
        budgetMs: plan.artifactBytes >= LARGE_STARTUP_WEIGHTS ? LARGE_STARTUP_BUDGET_MS : DEFAULT_STARTUP_BUDGET_MS,
        annotations: { ctx_size: plan.ctxSize, slots: plan.parallel.slots },
        admit: admitGpu(modelId, plan, command.name),
        verify: (proc) => verifyPlacement(proc, plan)
      })
    }),
    restore: { when: "at-once" },
    peakKey: ({ details: { spec, plan } }) => {
      // Without its prompt cache it needs less than the launch these peaks stand for.
      if (plan.reduced) return undefined
      const sha = spec === undefined ? "" : (primary(spec)?.sha256 ?? "")
      return sha === "" ? undefined : { artifactSha256: sha, launchShape: launchShape(plan.launch) }
    },
    whenReady: (resident, spare) => {
      const { spec, target } = resident.load.details
      const llama = target === undefined || target.backend.adapter === "llama-server/v1"
      const { imported, model, variant } = target ?? {}
      const entry = imported && model !== undefined && variant !== undefined ? toSpec(model, variant) : spec
      return entry !== undefined && d.store !== undefined && llama
        ? examine(d.store, resident, entry, spare)
        : Effect.void
    },
    logUnexpectedExit: Effect.logError("llama-server exited unexpectedly.")
  }

  const lifecycle = yield* makeSupervisor(d, kind)

  // ---- resolution and planning -------------------------------------------------------------

  /** Maps a requested model ("" = the default) to a configured id, with its catalog entry. */
  const resolve = Effect.fnUntraced(function* (model: string) {
    const id = model === "" ? (yield* defaultModel(true)).modelId : model
    if (!configuredIds(cfg, "llm").includes(id)) {
      // Imported models run without being configured.
      const { target } = yield* targetInQuestion(id)
      if (target === undefined || !target.imported || targetTask(target) === "") return yield* new ModelNotFoundError()
    }
    return { modelId: id, spec: d.catalog.byId(id) }
  })

  /** The launch plan for a model, without starting anything. */
  const plan = (modelId: string): Effect.Effect<LLMPlan, RuntimeFailure> =>
    Effect.flatMap(targetInQuestion(modelId), ({ target }) => planner.plan(modelId, target))

  /** What the next load would do under req, without loading anything. */
  const previewPlacement = Effect.fnUntraced(function* (
    modelId: string,
    req: PlacementRequest
  ): Effect.fn.Return<LLMPlan, RuntimeFailure> {
    if (d.placement === undefined) return yield* failure("placement planning is not available")
    const { target } = yield* targetInQuestion(modelId)
    const planned = yield* planner.plan(modelId, target)
    yield* placeWith(modelId, planned, target, req)
    return planned
  })

  // ---- admission questions -----------------------------------------------------------------

  const isRunning = (id: string) => lifecycle.resident()?.modelId === id

  const admissionIds = () => ["llm", ...(d.recovery?.idleIds("llm") ?? [])]

  /** The model a switch to id would load, installing nothing. */
  const switchTarget = Effect.fnUntraced(function* (
    id: string,
    assumeInstalled: boolean
  ): Effect.fn.Return<Target | undefined, RuntimeFailure | typeof NOT_INSTALLED> {
    const needsFiles = !isRunning(id) && !assumeInstalled
    const { target, err } = yield* targetInQuestion(id)
    if (err !== undefined) return yield* Effect.fail(err)
    const spec = planner.specFor(id, target)
    if (spec !== undefined && needsFiles && !(yield* installation(spec, d.modelsDir)).complete) {
      return yield* Effect.fail(NOT_INSTALLED)
    }
    return target
  })

  /** The demand of a switch to id at its full size. */
  const switchDemand = Effect.fnUntraced(function* (id: string) {
    const target = yield* switchTarget(id, false)
    return yield* planner.demandFor(id, yield* planner.plan(id, target), target)
  })

  /**
   * Why a switch to id, at its full size and beside the whole reserve, would be refused now with
   * margin bytes to spare, or undefined. Starts and stops nothing.
   */
  const fitsNow = (id: string, margin: number): Effect.Effect<unknown> =>
    Effect.suspend(() => {
      if (isRunning(id) && margin === 0) return Effect.undefined
      return switchDemand(id).pipe(
        Effect.flatMap((demand) =>
          d.memory.checkAdmission(margin > 0 ? padDemand(demand, margin) : demand, admissionIds())
        ),
        Effect.match({ onFailure: (e): unknown => e, onSuccess: () => undefined })
      )
    })

  /**
   * What a request for id would meet now: the demand a switch would use, crediting this runtime and
   * every idle one recovery could stop. assumeInstalled answers the memory question alone.
   */
  const previewAdmission = Effect.fnUntraced(function* (
    id: string,
    assumeInstalled: boolean
  ): Effect.fn.Return<{ readonly preview: AdmissionPreview; readonly demand: Demand }, RuntimeFailure> {
    const running = isRunning(id)
    const target = yield* switchTarget(id, assumeInstalled).pipe(
      Effect.mapError((e) => (e === NOT_INSTALLED ? new NotInstalledError({ modelId: id }) : e))
    )
    const { demand } = yield* chosenLoad(id, target, () => Effect.void)
    const preview = yield* d.memory.preview(demand, admissionIds())
    return { preview: running ? { ...preview, err: undefined } : preview, demand }
  })

  // ---- the default chat model --------------------------------------------------------------

  const chooser = new DefaultChooser({
    fits: fitsNow,
    busy: lifecycle.busy,
    modelName: (id) => {
      const s = d.catalog.byId(id)
      return s === undefined ? id : specName(s)
    }
  })

  /** The effective default chat model; see DefaultChooser. */
  const defaultModel = (decision: boolean): Effect.Effect<DefaultChoice> =>
    Effect.suspend(() => {
      const list = defaultLlmList(cfg)
      if (list.length >= 2) return chooser.choose(list, decision)
      const active = cfg.active["llm"] ?? ""
      const chat = active !== "" && isChat(active) ? active : (cfg.selected["llm"] ?? []).find(isChat)
      const id = chat ?? active
      return Effect.succeed({ modelId: id, preferred: id, reason: "" })
    })

  return {
    ...lifecycle,
    d,
    config: () => cfg,
    /** Replaces the configuration after the active model changed. */
    setConfig: (next: Config): void => {
      cfg = next
    },
    /** Sets the clock the default chooser reads (tests). */
    setClock: (now: () => number): void => {
      chooser.now = now
    },
    setPlacementSource: (source: PlacementSource | undefined): void => {
      d.placement = source
    },
    resolve,
    usedTools,
    plan,
    admissionDemand: planner.admissionDemand,
    previewPlacement,
    chatSettings: () => planner.chatSettings(),
    fitsNow,
    previewAdmission,
    defaultModel,
    /** The resident model and its plan, if any, and the requests in flight. */
    running: () => {
      const resident = lifecycle.resident()
      return {
        modelId: resident?.modelId ?? "",
        plan: resident?.load.details.plan,
        active: lifecycle.activity().inFlight
      }
    },
    /** The placement the running model was loaded with. */
    loadedPlacement: (modelId: string): LLMPlan | undefined =>
      isRunning(modelId) ? lifecycle.resident()?.load.details.plan : undefined,
    /** Names the active model while none is running. */
    snapshot: (): Snapshot => {
      const now = lifecycle.snapshot()
      return {
        ...now,
        state: configuredIds(cfg, "llm").length === 0 ? "disabled" : now.state,
        modelId: now.modelId || (cfg.active["llm"] ?? "")
      }
    }
  }
})

export type LLM = Effect.Success<ReturnType<typeof makeLLM>>
export const LLM = { make: makeLLM }

/** Records what a healthy llama-server says it supports. A failure only costs the report. */
const probe = (store: Store, resident: Resident<LlmDetails>, spec: Spec) =>
  probeLlamaServer(store, resident, spec).pipe(
    Effect.matchEffect({
      onFailure: (e) =>
        Effect.logDebug("Runtime capability probe failed.").pipe(
          Effect.annotateLogs({ runtime: "llm", model_id: resident.modelId, error: errorText(e) }),
          Effect.as(undefined)
        ),
      onSuccess: (rec) =>
        rec === undefined
          ? Effect.succeed(undefined)
          : Effect.logInfo(`Recorded runtime capabilities for ${resident.modelId} (${rec.buildInfo}).`).pipe(
              Effect.annotateLogs({
                event: "runtime.capabilities-recorded",
                category: "runtime",
                runtime: "llm",
                model_id: resident.modelId
              }),
              Effect.as(rec)
            )
    })
  )
