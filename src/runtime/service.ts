// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A media runtime (stt, tts, image or video), whose backend serves one request at a time. The
 * supervisor runs its lifecycle; this resolves a model, sizes it and builds its command.
 */
import { Effect, Result } from "effect"
import { installation } from "../catalog/download.ts"
import type { Spec } from "../catalog/spec.ts"
import type { AdmissionPreview } from "../memory/controller.ts"
import type { Demand } from "../memory/estimate.ts"
import { hasTask } from "../models/model.ts"
import { joinHostPort } from "../shared/address.ts"
import { errorText } from "../shared/errors.ts"
import type { Config } from "../store/config.ts"
import type { Endpoint } from "./access.ts"
import { ensureBinary } from "./binaries.ts"
import {
  failure,
  ModelNotFoundError,
  NotConfiguredError,
  NotInstalledError,
  type RuntimeFailure,
  StartupFailedError
} from "./errors.ts"
import { logSmallerLoad } from "./events.ts"
import { onPlannedGpu } from "./gpuPin.ts"
import type { Life } from "./life.ts"
import { configuredIds } from "./llm.ts"
import { chooseLoad } from "./loadSize.ts"
import { backendHost, mediaShape } from "./plan.ts"
import { serviceCommand } from "./serviceCommand.ts"
import { peakSha, serviceDemand } from "./serviceDemand.ts"
import {
  ensureInstalled,
  gpus,
  type LoadDetails,
  makeSupervisor,
  type RefusalContext,
  type RuntimeDeps,
  type RuntimeKind,
  type Snapshot,
  switchPreflight
} from "./supervisor.ts"
import { importedPictureFamily, platformName, runsHere, type Target, taskOf } from "./target.ts"
import { defaultVerify, type Verify } from "./video.ts"

const DEFAULT_STARTUP_MS = 60_000

export interface ServiceDeps extends RuntimeDeps {
  /** stt | tts | image | video */
  modality: string
  /** The catalog kind of the modality's models. */
  kind: string
  config: () => Config
  /** For custom voices (<root>/voices/<id>.wav) and the backend records. */
  rootDir: string
  /** Adds to the selection key (TTS: the custom voice set and the marking setting). */
  extraKey?: (() => Effect.Effect<string>) | undefined
  /** Per-root cache for backends (CrispASR voices, Metal caches). */
  cacheDir: string
  host: string
  port: number
  /** Checks a catalog artifact before a video launch (undefined: install.verify). */
  verify?: Verify | undefined
  /** Overrides managed executables by name (tests use a fake server). */
  binaries: Readonly<Record<string, string>>
  startupMs: number
}

export const serviceDeps = (
  d: Pick<ServiceDeps, "modality" | "catalog" | "memory" | "config"> & Partial<ServiceDeps>
): ServiceDeps => ({
  kind: d.modality,
  store: undefined,
  runtimesDir: "",
  modelsDir: "",
  rootDir: "",
  cacheDir: "",
  host: "127.0.0.1",
  port: 0,
  binaries: {},
  queueCapacity: 0,
  queueTimeoutMs: 0,
  startupMs: 0,
  hooks: {},
  ...d
})

interface MediaDetails extends LoadDetails {
  readonly target: Target
}

/**
 * A catalog image or stt model with missing files is still sized from the catalog, so a memory
 * refusal comes before the install. tts has no such preflight.
 */
const preflightsFromCatalog = (modality: string, spec: Spec | undefined, t: Target): boolean =>
  spec !== undefined && !t.imported && (modality === "image" || modality === "stt")

/** The preview when memory was not asked. */
const NO_PREVIEW: AdmissionPreview = {
  requestedBytes: 0,
  reserveBytes: 0,
  availableBytes: 0,
  poolId: "",
  err: undefined
}

const noSelection = () => new StartupFailedError({ detail: "no backend selection" })

/** The executable for name: the backend's own command, an override, or the managed pin. */
export const mediaBinary = (
  d: Pick<ServiceDeps, "binaries" | "runtimesDir">,
  life: Life,
  name: string,
  t: Target
): Effect.Effect<string, RuntimeFailure> => {
  const chosen = t.backend.launch?.command || d.binaries[name]
  if (chosen) return Effect.succeed(chosen)
  // An ended switch says so, whether or not this platform has a pin.
  if (life.done) return Effect.fail(life.cause!)
  const pinned = name === "sd-server" && t.backend.runtime?.executable === "sd-server-cuda" ? "sd-server-cuda" : name
  return life
    .bound(ensureBinary(d.runtimesDir, pinned))
    .pipe(Effect.mapError((e) => life.cause ?? failure(errorText(e))))
}

const makeService = Effect.fnUntraced(function* (d: ServiceDeps) {
  const { modality } = d
  const host = backendHost(d.host)
  const activeModel = () => d.config().active[d.kind] ?? ""
  const specFor = (t: Target) => (t.imported ? undefined : d.catalog.byId(t.modelId))
  const demand = (t: Target): Effect.Effect<Demand> => serviceDemand(d.catalog, d.store, t)

  // ---- loading -----------------------------------------------------------------------------

  /** The demand a request for a model is admitted with, given the memory there is now. */
  const chosenLoad = (t: Target) => chooseLoad(d, modality, [Effect.map(demand(t), (needed) => ({ demand: needed }))])

  /** Resolves the model through the gate, until the launch's life ends. */
  const launchTarget = Effect.fnUntraced(function* (
    life: Life,
    modelId: string
  ): Effect.fn.Return<Target, RuntimeFailure> {
    if (d.gate === undefined) return yield* noSelection()
    const a = yield* life.bound(d.gate(modelId))
    if (a.missing !== undefined) return yield* Effect.fail(a.missing)
    return a.target ?? (yield* noSelection())
  })

  const refusalContext = (previous: string, modelId: string): RefusalContext =>
    modality === "video" && previous === modelId
      ? [
          ["stage", "start-preflight"],
          ["model", modelId]
        ]
      : switchPreflight(previous, modelId)

  /** A model that fits becomes active before it is installed and started, and stays so if that fails. */
  const prepare = Effect.fnUntraced(function* (life: Life, modelId: string) {
    const target = yield* launchTarget(life, modelId)
    const { demand: needed } = yield* chosenLoad(target)
    const spec = specFor(target)
    const installed =
      spec !== undefined ? yield* Effect.result(ensureInstalled(d, life, modelId)) : Result.succeed(undefined)
    const previous = activeModel()
    const sized = Result.isSuccess(installed) || preflightsFromCatalog(modality, spec, target)
    const activates = d.activate !== undefined && !target.imported
    return {
      demand: needed,
      details: { target },
      replaces: previous,
      preflight: sized ? refusalContext(previous, modelId) : undefined,
      beforeStop: Effect.andThen(activates ? d.activate!(d.kind, modelId) : Effect.void, Effect.fromResult(installed)),
      afterStart: d.memory.mayTakeReserve(needed)
        ? logSmallerLoad(modality, modelId, undefined, needed, true)
        : Effect.void
    }
  })

  const kind: RuntimeKind<MediaDetails> = {
    runtime: modality,
    rootDir: d.rootDir,
    selectionKey: Effect.fnUntraced(function* (modelId) {
      const key = yield* d.selectionKey?.(modelId) ?? Effect.succeed("")
      return d.extraKey === undefined ? key : `${key}|${yield* d.extraKey()}`
    }),
    slots: () => 1,
    prepare,
    command: Effect.fnUntraced(function* (life, { details: { target } }) {
      const { backend } = target
      if (!runsHere(backend)) return yield* failure(`${backend.name} has no build for ${platformName()}`)
      const { dir, startupMs, ...command } = yield* serviceCommand(
        {
          modality,
          spec: specFor,
          binary: (l, name, t) => mediaBinary(d, l, name, t),
          store: d.store,
          rootDir: d.rootDir,
          runtimesDir: d.runtimesDir,
          cacheDir: d.cacheDir,
          allowExperimental: () => d.config().allowExperimental,
          topology: () => d.memory.topology(),
          verify: d.verify ?? defaultVerify,
          acceleratorBytes: (t) => Effect.map(demand(t), ({ acceleratorBytes }) => acceleratorBytes)
        },
        life,
        target,
        host,
        d.port
      )
      return yield* onPlannedGpu(yield* gpus(d), target, true, {
        ...command,
        cwd: dir,
        host,
        port: d.port,
        budgetMs: startupMs || d.startupMs || DEFAULT_STARTUP_MS,
        annotations: { backend_id: backend.id }
      })
    }),
    restore: {
      when: "memory-returns",
      reactivate: Effect.fnUntraced(function* (replaced, requested) {
        const selected = d.config().selected[d.kind] ?? []
        if (d.activate === undefined || activeModel() !== requested || !selected.includes(replaced)) return false
        yield* d.activate(d.kind, replaced)
        return true
      }),
      demand: (life, modelId) =>
        Effect.map(Effect.flatMap(launchTarget(life, modelId), chosenLoad), (load) => load.demand),
      isActive: (modelId) => activeModel() === modelId
    },
    peakKey: ({ details: { target } }) => {
      const sha = peakSha(d.catalog, target)
      return sha === "" ? undefined : { artifactSha256: sha, launchShape: mediaShape(target.backend.id) }
    },
    logUnexpectedExit: Effect.logWarning(`The ${modality} backend exited; the next request starts it again.`)
  }

  const lifecycle = yield* makeSupervisor(d, kind)

  // ---- questions ---------------------------------------------------------------------------

  const running = (): string => lifecycle.resident()?.modelId ?? ""

  /** What says which sizes a picture model makes: its catalog entry, or an import's own file. */
  const pictureFamily = Effect.fnUntraced(function* (
    modelId: string
  ): Effect.fn.Return<Pick<Spec, "family"> | undefined> {
    const spec = d.catalog.byId(modelId)
    if (spec !== undefined || d.gate === undefined) return spec
    const answer = yield* Effect.result(d.gate(modelId))
    const target = Result.isSuccess(answer) ? answer.success.target : undefined
    return target?.imported === true ? { family: importedPictureFamily(target) } : undefined
  })

  /** Maps a requested model ("" = the active one) to a configured or imported id of this modality. */
  const resolve = Effect.fnUntraced(function* (model: string): Effect.fn.Return<string, RuntimeFailure> {
    const id = model === "" ? activeModel() : model
    if (id === "") return yield* new NotConfiguredError()
    if (configuredIds(d.config(), d.kind).includes(id)) return id
    if (d.gate !== undefined) {
      const a = yield* Effect.result(d.gate(id))
      const t = Result.isSuccess(a) ? a.success.target : undefined
      if (t?.imported && t.model !== undefined && hasTask(t.model, taskOf(modality))) return id
    }
    return yield* new ModelNotFoundError()
  })

  /**
   * What a request for id would meet now, computed as a switch does, without installing. A memory
   * refusal comes before a missing install where the real path preflights from the catalog.
   * `missing` is the install a request would still need when memory admits it, or needs first (then
   * the preview is empty: memory was not asked).
   */
  const previewAdmission = Effect.fnUntraced(function* (
    id: string,
    assumeInstalled: boolean
  ): Effect.fn.Return<
    { readonly preview: AdmissionPreview; readonly demand: Demand; readonly missing: RuntimeFailure | undefined },
    RuntimeFailure
  > {
    if (d.gate === undefined) return yield* noSelection()
    const a = yield* d.gate(id)
    if (a.missing !== undefined) return yield* Effect.fail(a.missing)
    const t = a.target
    let missing: RuntimeFailure | undefined
    if (t === undefined) return yield* noSelection()
    const { demand: needed } = yield* chosenLoad(t)
    const spec = specFor(t)
    if (spec !== undefined && !assumeInstalled) {
      if (!(yield* installation(spec, d.modelsDir)).complete) missing = new NotInstalledError({ modelId: id })
    }
    if (missing !== undefined && !preflightsFromCatalog(modality, spec, t)) {
      return { preview: NO_PREVIEW, demand: needed, missing }
    }
    let p = yield* d.memory.preview(needed, [modality, ...(d.recovery?.idleIds(modality) ?? [])])
    if (running() === id) p = { ...p, err: undefined } // already loaded: nothing to admit
    return { preview: p, demand: needed, missing: p.err === undefined ? missing : undefined }
  })

  /** Refuses a catalog model whose files are incomplete when installing is not allowed. */
  const installConsent = Effect.fnUntraced(function* (modelId: string): Effect.fn.Return<void, NotInstalledError> {
    const spec = d.catalog.byId(modelId)
    if (spec === undefined || d.install !== undefined) return
    if (!(yield* installation(spec, d.modelsDir)).complete) return yield* new NotInstalledError({ modelId })
  })

  /** Media health tells only a running backend from an idle one. */
  const snapshot = (): Snapshot => {
    const now = lifecycle.snapshot()
    const state = { draining: "running", failed: "idle" }[now.state] ?? now.state
    return { ...now, state }
  }

  return {
    ...lifecycle,
    d,
    config: () => d.config(),
    /** Where the service's backend listens. */
    baseUrl: () => `http://${joinHostPort(host, d.port)}`,
    /** What requests to the resident backend carry. */
    headers: (): Endpoint["headers"] => lifecycle.resident()?.headers ?? {},
    resolve,
    pictureFamily,
    demand,
    previewAdmission,
    installConsent,
    snapshot,
    /** The resident model, "" without one. */
    running
  }
})

export type Service = Effect.Success<ReturnType<typeof makeService>>
export const Service = { make: makeService }
