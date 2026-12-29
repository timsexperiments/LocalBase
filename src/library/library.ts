// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The model sources (built-in and user catalog, imports) joined with this device's backend
 * selections. Model management, the CLI, the admin API, the UI and launch planning all read models
 * through it.
 */
import { Data, Effect, Result } from "effect"
import * as fs from "node:fs"
import { importedDir, type Plan, pruneStaging, type Result as Imported } from "../acquire/acquire.ts"
import {
  definition,
  type Definition,
  load as loadBackends,
  dir as backendsDir,
  type Registry
} from "../backends/definition.ts"
import { compareVersions } from "../backends/detect.ts"
import {
  deviceId as probeDeviceId,
  goArch,
  goos,
  type Host,
  INSTALLABLE,
  INSTALLED,
  MISSING,
  newHost
} from "../backends/host.ts"
import { MODE_MANUAL, type Recommendation, recommend, resolve } from "../backends/routing.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { ChangeLog } from "../shared/changeLog.ts"
import type { Spec } from "../catalog/spec.ts"
import { complete, inspectVariantSync, type Inspection } from "../models/inspect.ts"
import { fromSpec } from "../models/fromSpec.ts"
import {
  decodeModel,
  hasTask,
  marshalModel,
  type Model,
  model as makeModel,
  ROLE_PROJECTOR,
  variantById
} from "../models/model.ts"
import type { Root } from "../root/root.ts"
import { FileSystemError } from "../safefile/safefile.ts"
import { executable, hasPinnedRuntime, ownPrograms, pinnedTag, resolveBinary } from "../runtime/binaries.ts"
import { failure, LaunchError, ModelNotFoundError, RuntimeError, type RuntimeFailure } from "../runtime/errors.ts"
import { importCapabilities } from "../runtime/capabilities.ts"
import type { Gate, GateAnswer, Target } from "../runtime/target.ts"
import type { Store } from "../store/handle.ts"
import { quoted } from "../termsafe/termsafe.ts"
import { Jobs } from "./jobs.ts"
import { errorText } from "../shared/errors.ts"
import { compareBytes } from "../shared/order.ts"

/** An unknown model id. */
export class NotFoundError extends Data.TaggedError("NotFoundError")<{}> {
  override get message(): string {
    return "model not found"
  }
}

export class LibraryError extends Data.TaggedError("LibraryError")<{ readonly message: string }> {}

/** A model with where its files live. spec is undefined for imports. */
export interface Entry {
  readonly model: Model
  readonly dir: string
  readonly imported: boolean
  readonly spec: Spec | undefined
}

const importedEntry = (rootDir: string, definitionText: string): Entry | undefined => {
  const d = decodeModel(definitionText)
  if ("error" in d) return undefined
  return { model: d.model, dir: importedDir(rootDir, d.model.id), imported: true, spec: undefined }
}

/** A root's imported models, by id; a definition that doesn't decode is left out. */
export const importedEntries = (rootDir: string, store: Store) =>
  Effect.map(store.importedModels(), (rows) =>
    rows.flatMap((r) => importedEntry(rootDir, r.definition) ?? []).sort((a, b) => compareBytes(a.model.id, b.model.id))
  )

/** The state of each variant's files. */
export const inspectEntry = (e: Entry): Map<string, Inspection> =>
  new Map(e.model.variants.map((v) => [v.id, inspectVariantSync(v, e.dir)]))

/** Whether one of the model's variants has all its files. */
export const hasFiles = (e: Entry): boolean => [...inspectEntry(e).values()].some(complete)

const runsOnThisPlatform = (d: Definition): boolean =>
  d.platforms.some((p) => (p.os === goos() || p.os === "*") && (p.arch === goArch() || p.arch === "*"))

const cpuOnly = (d: Definition): boolean => d.platforms.every((p) => p.accelerator === "cpu")

/** Whether the pinned package is from before it could run this backend. */
export const predates = (d: Definition, tag = pinnedTag(d.runtime?.executable ?? "")): boolean =>
  tag !== undefined && compareVersions(tag, d.runtime?.since ?? "") < 0

/** Reports a backend's install state from the managed runtime layout and the person's own programs. */
export const installState =
  (runtimesDir: string, programs: Readonly<Record<string, string>>) =>
  (d: Definition): string => {
    if (!runsOnThisPlatform(d)) return MISSING
    if (d.launch !== undefined && d.launch.command !== "") return executable(d.launch.command) ? INSTALLED : MISSING
    // A program of the same name may be another build, which does not run this one.
    if (d.runtime === undefined || !(d.runtime.managed || cpuOnly(d))) return MISSING
    const own = programs[d.runtime.executable]
    if (own) return executable(own) ? INSTALLED : MISSING
    if (predates(d)) return MISSING
    if (typeof resolveBinary(runtimesDir, d.runtime.executable) === "string") return INSTALLED
    return hasPinnedRuntime(d.runtime.executable) ? INSTALLABLE : MISSING
  }

/** Reports a managed package for a built-in backend on this platform. */
export const packaged = (d: Definition): boolean =>
  d.runtime !== undefined &&
  runsOnThisPlatform(d) &&
  hasPinnedRuntime(d.runtime.executable) &&
  !predates(d) &&
  (d.runtime.managed || cpuOnly(d))

export const catalogEntry = (root: Root, s: Spec): Entry => ({
  model: fromSpec(s),
  dir: root.modelsDir(s.kind),
  imported: false,
  spec: s
})

/** The backend that runs a model on a device: the one chosen for it there, else the recommended one. */
export const selectionOf = Effect.fnUntraced(function* (
  device: {
    readonly registry: Registry
    readonly host: Host
    readonly deviceId: string
    readonly store: Store | undefined
  },
  e: Entry,
  inspections: ReadonlyMap<string, Inspection> = inspectEntry(e)
) {
  const c = device.store === undefined ? undefined : yield* device.store.backendChoice(e.model.id, device.deviceId)
  const choice = c === undefined ? undefined : { mode: MODE_MANUAL, backendId: c.backendId, variantId: c.variantId }
  return resolve(device.registry, e.model, device.host, inspections, choice)
})

const LLM_TASKS = ["chat", "embeddings", "decision"]

/** The model view of one root on this device. */
export class Library {
  readonly jobs: Jobs
  /** Where changes made through this library are recorded; the gateway and its pages share it. */
  readonly changes = new ChangeLog()
  private stamp = "unset"
  private currentHost: Host

  constructor(
    readonly root: Root,
    public store: Store,
    readonly catalog: Catalog,
    readonly registry: Registry,
    readonly deviceId: string,
    accelerators: ReadonlyArray<string>,
    private readonly programs: Readonly<Record<string, string>>
  ) {
    this.currentHost = newHost(accelerators, registry, installState(root.runtimesDir, programs), packaged)
    this.jobs = new Jobs(this)
  }

  /** Reloads the registry when backends.d changed (a backend added or removed while the gateway runs). */
  refresh(): void {
    let stamp = ""
    try {
      for (const name of fs.readdirSync(backendsDir(this.root.dir)).sort()) {
        try {
          stamp += name + String(fs.lstatSync(`${backendsDir(this.root.dir)}/${name}`).mtimeMs) + ";"
        } catch {
          // gone meanwhile
        }
      }
    } catch {
      stamp = ""
    }
    if (stamp === this.stamp) return
    this.registry.reloadSync(this.root.dir)
    this.stamp = stamp
    this.currentHost = newHost(
      this.currentHost.accelerators,
      this.registry,
      installState(this.root.runtimesDir, this.programs),
      packaged
    )
  }

  /** This device as detection sees it. */
  host(): Host {
    this.refresh()
    return this.currentHost
  }

  imported() {
    return importedEntries(this.root.dir, this.store)
  }

  /** Lists catalog models, then imports. */
  entries() {
    // Refreshed each time the effect runs, not when it is built.
    return Effect.suspend(() => {
      this.refresh()
      const catalog = this.catalog.all().map((s) => catalogEntry(this.root, s))
      return Effect.map(this.imported(), (imported) => [...catalog, ...imported])
    })
  }

  /** One imported model, reading only its row, or undefined when id isn't one. */
  importedById(id: string) {
    return Effect.map(this.store.importedModelById(id), (row) =>
      row === undefined ? undefined : importedEntry(this.root.dir, row.definition)
    )
  }

  get(id: string) {
    const self = this
    return Effect.gen(function* () {
      const s = self.catalog.byId(id)
      if (s !== undefined) return catalogEntry(self.root, s)
      const found = (yield* self.imported()).find((e) => e.model.id === id)
      if (found === undefined) return yield* new NotFoundError()
      return found
    })
  }

  inspect(e: Entry): Map<string, Inspection> {
    return inspectEntry(e)
  }

  /** Resolves the backend that runs a model on this device. */
  selection(e: Entry) {
    return Effect.suspend(() => {
      const { registry, deviceId, store } = this
      return selectionOf({ registry, deviceId, store, host: this.host() }, e)
    })
  }

  /** What an import can do: the variant that runs here, by its files and what the engine said of it. */
  capabilities(e: Entry) {
    const self = this
    return Effect.gen(function* () {
      const picked = e.model.variants.length > 1 ? yield* Effect.result(self.selection(e)) : undefined
      const variantId = picked !== undefined && Result.isSuccess(picked) ? picked.success.variantId : ""
      return yield* importCapabilities(self.store, self.catalog, e, variantId)
    })
  }

  /** Stores a manual choice. Any registered backend is accepted, whatever detection says. */
  setBackend(id: string, backendId: string, variantId: string) {
    const self = this
    return Effect.gen(function* () {
      self.refresh()
      const e = yield* self.get(id)
      if (self.registry.get(backendId) === undefined) {
        return yield* new LibraryError({ message: `backend ${quoted(backendId)} is not registered` })
      }
      if (variantId !== "" && variantById(e.model, variantId) === undefined) {
        return yield* new LibraryError({ message: `model ${id} has no variant ${quoted(variantId)}` })
      }
      yield* self.store.setBackendChoice(id, self.deviceId, backendId, variantId)
      return yield* self.selection(e)
    })
  }

  /** Returns a model to automatic selection on this device. */
  resetBackend(id: string) {
    const self = this
    return Effect.gen(function* () {
      const e = yield* self.get(id)
      yield* self.store.resetBackendChoice(id, self.deviceId)
      return yield* self.selection(e)
    })
  }

  /** Stores an imported model and, when the person chose a backend at import time, that manual choice. */
  saveImport(res: Imported, backendId: string) {
    const self = this
    return Effect.gen(function* () {
      yield* self.store.saveImportedModel(res.model.id, marshalModel(res.model))
      if (backendId !== "" && backendId !== "auto") return yield* self.setBackend(res.model.id, backendId, "")
      return yield* self.selection(yield* self.get(res.model.id))
    })
  }

  /**
   * Stores a model definition exported elsewhere as an import here: only the definition, with its
   * origin "import", so its files are downloaded separately and its backend is chosen automatically
   * on this device. Returns the model as stored.
   */
  addDefinition(m: Model): Effect.Effect<Model, Effect.Error<ReturnType<Store["saveImportedModel"]>>> {
    const stored: Model = { ...m, origin: "import" }
    return Effect.as(this.store.saveImportedModel(stored.id, marshalModel(stored)), stored)
  }

  /**
   * Removes an imported model's files, its definition and every device's choice for it. The files go first:
   * after a failure or a crash the model is still listed, so it can be removed again.
   */
  deleteImported(e: Entry) {
    const self = this
    return Effect.gen(function* () {
      yield* Effect.try({
        try: () => fs.rmSync(e.dir, { recursive: true, force: true }),
        catch: (err) => FileSystemError.from(e.dir, err)
      })
      yield* self.store.deleteImportedModel(e.model.id)
    })
  }

  /** Resolves a model for the LLM runtime through the selection. */
  gate(): Gate {
    return this.gateFor(...LLM_TASKS)
  }

  /** Resolves models of the given tasks through the selection. */
  gateFor(...tasks: ReadonlyArray<string>): Gate {
    const self = this
    return (modelId) =>
      Effect.gen(function* () {
        const got = yield* Effect.result(self.get(modelId))
        if (Result.isFailure(got)) {
          return yield* got.failure instanceof NotFoundError
            ? new ModelNotFoundError()
            : failure(errorText(got.failure))
        }
        const e = got.success
        if (!tasks.some((t) => hasTask(e.model, t))) return yield* new ModelNotFoundError()
        const s = yield* self.selection(e).pipe(Effect.mapError((err) => failure(errorText(err))))
        const target = (backend: Definition): Target => ({
          modelId,
          model: e.model,
          variant: variantById(e.model, s.variantId),
          backend,
          dir: e.dir,
          manual: s.mode === MODE_MANUAL,
          imported: e.imported
        })
        // A target whose backend is gone or never chosen carries a placeholder: the answer's error comes first.
        const none = (missing: RuntimeFailure): GateAnswer => ({
          target: target(definition({ id: s.backendId })),
          missing
        })
        if (s.unavailable) {
          return none(
            new LaunchError({
              code: "backend_unavailable",
              message: `The backend chosen for ${modelId} (${s.backendId}) is no longer registered. Choose another backend for this model.`
            })
          )
        }
        const backend = s.backendId === "" ? undefined : self.registry.get(s.backendId)
        if (backend === undefined) {
          return none(
            new LaunchError({
              code: "backend_not_selected",
              message: `No backend is selected for ${modelId} on this device. To see which can run it, and why others can't: local-base models backend ${modelId}`
            })
          )
        }
        const t = target(backend)
        if (t.variant === undefined) {
          return {
            target: t,
            missing: new LaunchError({
              code: "backend_not_selected",
              message: "The selected variant no longer exists. Select a backend to run this model."
            })
          }
        }
        if (e.imported && s.needsDownload.length > 0) {
          return {
            target: t,
            missing: new LaunchError({
              code: "model_assets_missing",
              message: `${modelId} is missing files: [${s.needsDownload.join(" ")}]. Import them again or choose another variant.`
            })
          }
        }
        return { target: t }
      })
  }

  /**
   * Rates a resolved import before downloading, from the facts the source publishes. The recommendation is
   * checked again against the downloaded files.
   */
  preview(p: Plan): Recommendation {
    this.refresh()
    const vision = p.task === "chat" && p.files.some((f) => f.role === ROLE_PROJECTOR)
    const m = makeModel({
      id: p.id,
      name: p.name,
      tasks: p.task === "" ? [] : [p.task],
      capabilities: vision ? ["vision"] : [],
      variants: [p.preview]
    })
    return recommend(this.registry, m, this.host())
  }

  /**
   * Identifies a model's current selection: the stored manual choice (or automatic mode) and the registry
   * state. One primary-key read, cheap enough for every request.
   */
  selectionKey(modelId: string): Effect.Effect<string> {
    // Refreshed each time the effect runs, not when it is built.
    return Effect.suspend(() => {
      this.refresh()
      const stamp = this.stamp
      return this.store.backendChoice(modelId, this.deviceId).pipe(
        Effect.map((c) => (c === undefined ? `auto|${stamp}` : `manual|${c.backendId}|${c.variantId}|${stamp}`)),
        Effect.orElseSucceed(() => "error")
      )
    })
  }

  // The imports, in jobs.ts.
  prepareImport(plan: Plan) {
    return this.jobs.prepareImport(plan)
  }
  publishImport(fetched: Parameters<Jobs["publishImport"]>[0], plan: Plan, backend: string) {
    return this.jobs.publishImport(fetched, plan, backend)
  }
  importLimits(plan: Plan) {
    return this.jobs.importLimits(plan)
  }
  startImport(plan: Plan, backend: string) {
    return this.jobs.start(plan, backend)
  }
  cancelImport(id: string): boolean {
    return this.jobs.cancel(id)
  }
  stopImports(graceMs: number) {
    return this.jobs.stop(graceMs)
  }
  job(id: string) {
    return this.jobs.job(id)
  }
}

export const open = Effect.fnUntraced(function* (
  r: Root,
  st: Store,
  cat: Catalog,
  accelerators: ReadonlyArray<string>
) {
  const reg = yield* loadBackends(r.dir)
  const id = yield* probeDeviceId({})
  const l = new Library(r, st, cat, reg, id, accelerators, yield* ownPrograms)
  l.refresh()
  yield* pruneStaging(r.dir, "")
  return l
})

export { RuntimeError }
