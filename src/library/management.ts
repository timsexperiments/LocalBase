// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The catalog with install state, and install, uninstall, enable, disable, activate and cancel. One
 * install runs at a time in the background, and its progress is kept under the root. "active" means the
 * persisted default, not a resident runtime.
 */
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Queue, Result } from "effect"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import type { Catalog } from "../catalog/catalog.ts"
import { loadRoot } from "../catalog/feed.ts"
import { isImageCheckpoint, type Spec, totalArtifactBytes } from "../catalog/spec.ts"
import { updateConfig, updateConfigLeased } from "../conf/active.ts"
import { enableInstalled, canBeDefaultLlm, ineligible } from "../conf/conf.ts"
import * as Install from "../install/install.ts"
import { checkFailure, REASON_INTERRUPTED, REASON_UNKNOWN, reasonOfCause } from "../install/reason.ts"
import { withOperation } from "../lease/lease.ts"
import type { Root } from "../root/root.ts"
import type { LLM } from "../runtime/llm.ts"
import type { Service } from "../runtime/service.ts"
import { readOwnedRegular, writePrivateAtomic } from "../safefile/safefile.ts"
import type { Actor, ChangeLog } from "../shared/changeLog.ts"
import { isObject } from "../shared/guards.ts"
import { compareBytes } from "../shared/order.ts"
import { Refused, refused } from "../shared/refusal.ts"
import { cloneConfig, type Config } from "../store/config.ts"
import type { Store } from "../store/handle.ts"
import {
  artifactPaths,
  asFailure,
  type Checked,
  type Facts,
  factsOf,
  ManagementFailure,
  missingArtifacts,
  safeFile,
  type Storage,
  storageAt
} from "./files.ts"
import { deselect, inUse, planRemoval, type Removal } from "./remove.ts"

/** The runtimes model management reads and unloads. */
export interface Runtimes {
  readonly llm: LLM
  readonly stt?: Service | undefined
  readonly tts?: Service | undefined
  readonly image?: Service | undefined
  readonly video?: Service | undefined
}

export interface ManagementOptions {
  readonly store: Store
  readonly root: Root
  readonly catalog: Catalog
  readonly runtimes: Runtimes
  readonly changes: ChangeLog
  /**
   * Applies what only this process has (the environment, serve's flags) to a saved configuration;
   * undefined applies nothing.
   */
  readonly overrides?: ((c: Config) => Effect.Effect<void>) | undefined
  /**
   * What downloads a model (tests: a stand-in that reports progress, waits or fails); undefined is
   * install.model.
   */
  readonly installModel?: ((spec: Spec, dir: string, o: Install.Options) => Effect.Effect<unknown, unknown>) | undefined
}

export interface Operation {
  readonly action: string
  /** running | complete | failed | cancelled */
  readonly state: string
  readonly detail: string
  readonly downloadedBytes: number | undefined
  readonly totalBytes: number | undefined
  /** Why a failed install failed (an install reason); detail stays the sentence it was. */
  readonly error?: { readonly reason: string } | undefined
  /** What an install found wrong with a file that was here, in sentences without paths. */
  readonly note?: string | undefined
}

export const completed = (action: string): Operation => ({
  action,
  state: "complete",
  detail: "Complete",
  downloadedBytes: undefined,
  totalBytes: undefined
})

export const operationJson = (op: Operation) => ({
  action: op.action,
  state: op.state,
  detail: op.detail,
  downloadedBytes: op.downloadedBytes ?? null,
  totalBytes: op.totalBytes ?? null,
  error: op.error === undefined ? undefined : { reason: op.error.reason },
  note: op.note
})

/** The outcome of an install the gateway stopped; the partial stays, and the next install resumes it. */
export const INTERRUPTED_DETAIL = "Interrupted when the gateway stopped. Install again to resume."

/**
 * The end of a failed install's sentence when there is a part to go on from. A file that changed
 * upstream can't be continued, so it says that too.
 */
export const PARTIAL_KEPT_DETAIL =
  "The downloaded part is kept, so installing again continues from it (or starts over if the file has changed)."

export const FAILED_DETAIL = "Installation failed. Check storage, network access, and catalog verification."

/** The outcome of an install someone cancelled. It has no error: nothing went wrong. */
export const CANCEL_DETAIL = "Installation cancelled. The downloaded part is kept, so installing again resumes it."

/** How long a cancel waits for the install to end before answering with it still running. */
export const CANCEL_WAIT_MS = 5000

/** How often a running install's progress is written to the operations file, at most. */
const PERSIST_EVERY_MS = 2000

/** The install running now. */
interface Installing {
  readonly modelId: string
  /** Cancels it: by a person (cancel) or by a shutdown. */
  cancel: () => void
  readonly done: Deferred.Deferred<void>
}

/** The operations and the one install. */
class Progress {
  readonly operations = new Map<string, Operation>()
  installing = ""
  current: Installing | undefined = undefined
  readonly inFlight = new Set<Fiber.Fiber<unknown, unknown>>()
  /** The gateway is stopping: a cancelled install was interrupted, not cancelled by a person. */
  stopping = false
  saved = 0

  /** "" for a handler without a root: nothing is kept. */
  constructor(readonly path: string) {}

  /** The operations as written, ids sorted. */
  text(): string {
    const ids = [...this.operations.keys()].sort(compareBytes)
    const operations = Object.fromEntries(ids.map((id) => [id, operationJson(this.operations.get(id)!)]))
    return JSON.stringify({ operations, version: 1 })
  }

  /** Writes the operations file (progress at most every two seconds). */
  persist(force: boolean): Effect.Effect<void> {
    if (this.path === "" || (!force && Date.now() - this.saved < PERSIST_EVERY_MS)) return Effect.void
    this.saved = Date.now()
    const path = this.path
    const text = this.text()
    return Effect.try(() => fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 })).pipe(
      Effect.andThen(writePrivateAtomic(path, text)),
      Effect.ignore
    )
  }
}

const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined)
const str = (v: unknown): string => (typeof v === "string" ? v : "")

/** A saved operation; undefined for null. */
const savedOperation = (v: unknown): Operation | undefined => {
  if (!isObject(v)) return undefined
  const e = v["error"]
  return {
    action: str(v["action"]),
    state: str(v["state"]),
    detail: str(v["detail"]),
    downloadedBytes: num(v["downloadedBytes"]),
    totalBytes: num(v["totalBytes"]),
    error: isObject(e) ? { reason: str(e["reason"]) } : undefined,
    note: str(v["note"]) || undefined
  }
}

export class ModelManagement {
  private constructor(
    readonly opts: ManagementOptions,
    private readonly progress: Progress
  ) {}

  /**
   * Model management for o, with the operations a previous gateway left under its root. An install that
   * was running then is recorded as interrupted.
   */
  static make(o: ManagementOptions): Effect.Effect<ModelManagement> {
    return Effect.gen(function* () {
      const rootDir = o.root.dir
      const m = new Progress(rootDir === "" ? "" : join(rootDir, "runtime", "model-operations.json"))
      if (m.path !== "") {
        const read = yield* Effect.result(readOwnedRegular(m.path))
        let saved: unknown
        if (Result.isSuccess(read)) {
          try {
            saved = JSON.parse(new TextDecoder().decode(read.success))
          } catch {
            saved = undefined
          }
        }
        if (isObject(saved) && saved["version"] === 1) {
          const ops = saved["operations"]
          for (const [id, v] of Object.entries(isObject(ops) ? ops : {})) {
            let op = savedOperation(v)
            if (op === undefined) continue
            if (op.state === "running") {
              op = { ...op, state: "failed", detail: INTERRUPTED_DETAIL, error: { reason: REASON_INTERRUPTED } }
            }
            if (op.state === "failed" && op.error === undefined) {
              op = { ...op, error: { reason: REASON_UNKNOWN } } // recorded before reasons existed
            }
            m.operations.set(id, op)
          }
          yield* m.persist(true)
        }
      }
      return new ModelManagement(o, m)
    })
  }

  get llm(): LLM {
    return this.opts.runtimes.llm
  }

  private services(): Array<Service | undefined> {
    const r = this.opts.runtimes
    return [r.stt, r.tts, r.image, r.video]
  }

  /** "" when none is. */
  get installing(): string {
    return this.progress.installing
  }

  /** The operation recorded for a model (a copy), if any. */
  operation(modelId: string): Operation | undefined {
    return this.progress.operations.get(modelId)
  }

  artifactPaths(spec: Spec): Array<string> {
    return artifactPaths(this.opts.root.dir, spec)
  }

  /** What is on disk of a model, and whether its download size is authoritative. */
  inspectModel(spec: Spec): Checked<Facts> {
    return factsOf(this.opts.root.dir, spec)
  }

  /** The models a runtime holds or is switching to. */
  referencedModels(): Set<string> {
    const out = this.heldModels()
    const id = this.llm.snapshot().modelId
    if (id !== "") out.add(id)
    return out
  }

  /**
   * The models a runtime has loaded or is loading now. Unlike referencedModels, a configured default that is
   * not loaded is not among them.
   */
  heldModels(): Set<string> {
    return new Set([this.llm, ...this.services()].flatMap((runtime) => runtime?.loadedOrLoading() ?? []))
  }

  /**
   * Why installing spec could disturb a model in use: a runtime holds one of its files, or a selected or
   * active model that could be loaded at any moment shares them. A selected model with files missing cannot
   * be loaded, so it blocks nothing, and neither does a shared file that verified: the install only reads it.
   */
  installConflict(cfg: Config, spec: Spec, held: ReadonlySet<string>): string {
    const dir = this.opts.root.modelsDir(spec.kind)
    const targets = new Map(spec.artifacts.map((a) => [join(dir, a.filename), a]))
    const written = (path: string) => {
      const artifact = targets.get(path)
      return artifact !== undefined && !Install.isVerified(path, artifact, dir)
    }
    for (const other of this.opts.catalog.all()) {
      if (other.modelId !== spec.modelId && !this.artifactPaths(other).some(written)) continue
      const configured =
        (cfg.selected[other.kind] ?? []).includes(other.modelId) || cfg.active[other.kind] === other.modelId
      if (held.has(other.modelId) || (configured && this.mayBeInstalled(other))) {
        if (other.modelId === spec.modelId) {
          return "Disable this model and wait for the runtime to release it before installing."
        }
        return `Disable ${other.modelId} and wait for its runtime to release shared artifacts before installing.`
      }
    }
    return ""
  }

  /**
   * True unless the model is known to have files missing; a model that cannot be inspected counts as
   * installed, which refuses the install.
   */
  mayBeInstalled(spec: Spec): boolean {
    const f = this.inspectModel(spec)
    return Result.isFailure(f) || f.success.installed
  }

  /** True only when the model is known not to be installed. */
  missingFiles(spec: Spec): boolean {
    return !this.mayBeInstalled(spec)
  }

  /** The refusal for disabling the active LLM. It names a way out that works from this state. */
  disableDefaultMessage(spec: Spec): string {
    for (const other of this.opts.catalog.all()) {
      if (
        other.kind === "llm" &&
        other.modelId !== spec.modelId &&
        canBeDefaultLlm(other) &&
        !this.missingFiles(other)
      ) {
        return "Activate another LLM before disabling the default."
      }
    }
    if (this.missingFiles(spec)) {
      return "Install another LLM first. It becomes the default, and this one can then be disabled."
    }
    return "This is the only LLM installed, and one must stay the default. Install another LLM and activate it, then disable this one."
  }

  /** A failed install's sentence. */
  failedInstallDetail(spec: Spec): string {
    return this.partialKept(spec) ? `${FAILED_DETAIL} ${PARTIAL_KEPT_DETAIL}` : FAILED_DETAIL
  }

  /** Whether a failed install left a part of any of a model's files. */
  partialKept(spec: Spec): boolean {
    return spec.artifacts.some((a) => {
      const info = safeFile(this.opts.root.dir, join(this.opts.root.modelsDir(spec.kind), a.filename) + ".partial")
      return Result.isSuccess(info) && info.success !== undefined && info.success.size > 0
    })
  }

  /** Hands a saved configuration to the runtimes, with this process's overrides, which are never saved. */
  readonly publish = (saved: Config): Effect.Effect<void> => {
    const next = cloneConfig(saved)
    const overridden = this.opts.overrides?.(next) ?? Effect.void
    return Effect.andThen(
      overridden,
      Effect.sync(() => this.llm.setConfig(next))
    )
  }

  /** Changes the saved configuration and hands it to the runtimes. It takes the root lease, unless the caller holds it. */
  updateConfig<E>(
    change: (c: Config) => Result.Result<void, E>,
    leased = false
  ): Effect.Effect<void, E | ManagementFailure> {
    let rejected: E | undefined
    const checked = (c: Config) =>
      Result.mapError(change(c), (e) => {
        rejected = e
        return e
      })
    const { root, store } = this.opts
    const update = leased
      ? updateConfigLeased(store, checked, this.publish)
      : updateConfig(root.dir, store, checked, this.publish)
    return update.pipe(Effect.mapError((e) => (e === rejected ? (e as E) : new ManagementFailure({ cause: e }))))
  }

  /** Takes up the catalog and configuration another process saved under this root. */
  readonly refresh = Effect.fn("library.refresh")(
    { self: this },
    function* () {
      const catalog = yield* loadRoot(this.opts.root.dir).pipe(Effect.mapError(asFailure))
      this.opts.catalog.replace(catalog)
      yield* this.updateConfig(() => Result.succeed(undefined))
      return completed("refresh")
    },
    Effect.uninterruptible
  )

  /** A freshly installed model can be used at once, and becomes the default when the current one can't run. */
  enableInstalled(spec: Spec): Effect.Effect<void, ManagementFailure> {
    return this.updateConfig((c) => {
      enableInstalled(c, spec, this.opts.catalog, (other) => !this.missingFiles(other))
      return Result.succeed(undefined)
    })
  }

  /** The catalog with install state, and the storage of the root. */
  readManagement(): { readonly storage: Storage; readonly entries: Array<Record<string, unknown>> } {
    const cfg = this.llm.config()
    const held = this.heldModels()
    const installing = this.progress.installing
    const entries: Array<Record<string, unknown>> = []
    for (const spec of this.opts.catalog.all()) {
      if (spec.qualificationState === "experimental" && !cfg.allowExperimental) continue
      let reason = ""
      let facts: Facts = { installed: false, installedBytes: 0, downloadBytes: undefined }
      let err: Refused | ManagementFailure | undefined
      const inspected = this.inspectModel(spec)
      if (Result.isFailure(inspected)) {
        err = inspected.failure // not installed, so nothing is counted
      } else {
        facts = inspected.success
        const checksums = safeFile(this.opts.root.dir, join(this.opts.root.modelsDir(spec.kind), ".checksums.json"))
        if (Result.isFailure(checksums)) err = checksums.failure
      }
      if (err !== undefined) reason = err instanceof Refused ? err.message : "Could not inspect model storage."
      const available = storageAt(this.opts.root.modelsDir(spec.kind)).availableBytes
      const eligibility = ineligible(spec, cfg.allowExperimental)
      const conflict = this.installConflict(cfg, spec, held)
      if (eligibility !== "") reason = eligibility
      else if (installing !== "") reason = "Wait for the current installation to finish."
      else if (conflict !== "") reason = conflict
      else if (reason === "" && facts.downloadBytes === undefined) {
        reason = "Catalog model lacks authoritative sizes or SHA-256 hashes."
      } else if (reason === "" && available === undefined) reason = "Could not determine available storage."
      else if (reason === "" && available !== undefined && available < (facts.downloadBytes ?? 0)) {
        reason = "Insufficient storage for model installation."
      }
      const op = this.progress.operations.get(spec.modelId)
      entries.push({
        id: spec.modelId,
        installed: facts.installed,
        installedBytes: facts.installedBytes,
        downloadBytes: facts.downloadBytes ?? null,
        enabled: (cfg.selected[spec.kind] ?? []).includes(spec.modelId),
        active: cfg.active[spec.kind] === spec.modelId,
        canInstall: reason === "",
        installUnavailableReason: reason === "" ? null : reason,
        operation: op === undefined ? null : operationJson(op)
      })
    }
    return { storage: storageAt(this.opts.root.dir), entries }
  }

  /** The catalog model an action is for, once the action may run. */
  private admit(modelId: string, action: string): Checked<Spec> {
    const spec = this.opts.catalog.byId(modelId)
    if (spec === undefined) return Result.fail(refused(400, "invalid_request", "Unknown catalog model."))
    if (this.progress.installing !== "") {
      return Result.fail(refused(409, "conflict", "Wait for the current installation to finish."))
    }
    if (action === "install" || action === "enable" || action === "activate") {
      const reason = ineligible(spec, this.llm.config().allowExperimental)
      if (reason !== "") return Result.fail(refused(400, "invalid_request", reason))
    }
    return Result.succeed(spec)
  }

  /** Accepts an install without writing its audit line: for an operation that writes its own. */
  begin(modelId: string): Effect.Effect<Operation, Refused | ManagementFailure> {
    return Effect.suspend(() => {
      const spec = this.admit(modelId, "install")
      return Result.isFailure(spec) ? Effect.fail(spec.failure) : this.startInstall(spec.success)
    })
  }

  private audit(action: string, modelId: string, actor: Actor) {
    return this.opts.changes.changed("models", actor, { action, targetKind: "model", targetId: modelId })
  }

  /** Starts downloading a model; it answers once the install is accepted. */
  readonly install = Effect.fn("library.install")(
    { self: this },
    function* (modelId: string, actor: Actor) {
      const op = yield* this.begin(modelId)
      yield* this.audit("install", modelId, actor)
      return op
    },
    Effect.uninterruptible
  )

  private change(action: "uninstall" | "enable" | "disable" | "activate", modelId: string, actor: Actor) {
    const self = this
    return Effect.gen(function* () {
      const found = self.admit(modelId, action)
      if (Result.isFailure(found)) return yield* Effect.fail(found.failure)
      const spec = found.success
      if (action === "uninstall") yield* self.removeFiles(spec)
      else yield* self.updateConfig((c) => self.select(c, spec, action))
      const done = completed(action)
      self.progress.operations.set(modelId, done)
      yield* self.progress.persist(true)
      yield* self.audit(action, modelId, actor)
      return done
    }).pipe(Effect.uninterruptible, Effect.withSpan(`library.${action}`))
  }

  uninstall(modelId: string, actor: Actor) {
    return this.change("uninstall", modelId, actor)
  }

  enable(modelId: string, actor: Actor) {
    return this.change("enable", modelId, actor)
  }

  disable(modelId: string, actor: Actor) {
    return this.change("disable", modelId, actor)
  }

  /** Enables an installed model and makes it the default of its kind. */
  activate(modelId: string, actor: Actor) {
    return this.change("activate", modelId, actor)
  }

  private select(c: Config, spec: Spec, action: "enable" | "disable" | "activate"): Checked<void> {
    const { kind, modelId } = spec
    const selected = c.selected[kind] ?? []
    if (action === "disable") {
      if (c.active[kind] === modelId) {
        if (kind === "llm") return Result.fail(refused(409, "conflict", this.disableDefaultMessage(spec)))
        c.active[kind] = ""
      }
      c.selected[kind] = selected.filter((id) => id !== modelId)
      return Result.succeed(undefined)
    }
    const f = this.inspectModel(spec)
    if (Result.isFailure(f)) return Result.fail(f.failure)
    if (!f.success.installed) return Result.fail(refused(409, "conflict", "Install the model first."))
    if (!selected.includes(modelId)) c.selected[kind] = [...selected, modelId]
    if (action === "activate") c.active[kind] = modelId
    // Turning one on also replaces a default whose files are gone.
    else enableInstalled(c, spec, this.opts.catalog, (other) => !this.missingFiles(other))
    return Result.succeed(undefined)
  }

  private planRemoval(spec: Spec, config: Config): Checked<Removal> {
    return planRemoval(
      { rootDir: this.opts.root.dir, catalog: this.opts.catalog, config, held: this.heldModels() },
      spec
    )
  }

  /** Refuses a removal that couldn't finish, before anything is unloaded or changed. */
  checkRemoval(spec: Spec): Effect.Effect<void, Refused | ManagementFailure> {
    return Effect.suspend(() => {
      const found = this.admit(spec.modelId, "remove")
      if (Result.isFailure(found)) return Effect.fail(found.failure)
      return Effect.asVoid(Effect.fromResult(this.planRemoval(spec, this.llm.config())))
    })
  }

  /** Stops offering a model that is on its way out, under the root lease the caller holds. */
  deselect(model: { readonly kind: string; readonly modelId: string }): Effect.Effect<void, ManagementFailure> {
    return this.updateConfig((c) => {
      deselect(this.opts.root.dir, this.opts.catalog, c, model)
      return Result.succeed(undefined)
    }, true)
  }

  /** Deletes a deselected model's files, under the root lease the caller holds; the bytes that freed. */
  deleteFiles(spec: Spec): Effect.Effect<number, Refused | ManagementFailure> {
    return Effect.flatMap(this.savedConfig(), (saved) =>
      Effect.suspend(() => (this.heldModels().has(spec.modelId) ? inUse() : this.unlink(spec, saved)))
    )
  }

  /** Records that a model is gone, so its last install isn't what is told of it. */
  noteRemoved(modelId: string): Effect.Effect<void> {
    this.progress.operations.set(modelId, completed("remove"))
    return this.progress.persist(true)
  }

  private savedConfig(): Effect.Effect<Config, ManagementFailure> {
    return this.opts.store.loadConfig().pipe(Effect.mapError(asStoreFailure))
  }

  /** Deletes a model's files that no other model uses, all in one turn, so that no load starts between them. */
  private unlink(spec: Spec, config: Config): Effect.Effect<number, Refused | ManagementFailure> {
    return Effect.suspend(() => {
      const plan = this.planRemoval(spec, config)
      if (Result.isFailure(plan)) return Effect.fail(plan.failure)
      return Effect.try({
        try: () => {
          for (const { path } of plan.success.files) fs.unlinkSync(path)
          return plan.success.bytes
        },
        catch: (cause) => new ManagementFailure({ cause })
      })
    })
  }

  /** Deletes the files of a model that nothing has chosen or loaded. */
  private removeFiles(spec: Spec): Effect.Effect<number, Refused | ManagementFailure> {
    const self = this
    const { kind, modelId } = spec
    return withOperation(
      this.opts.root.dir,
      "uninstall model",
      Effect.gen(function* () {
        const saved = yield* self.savedConfig()
        const chosen = (saved.selected[kind] ?? []).includes(modelId) || saved.active[kind] === modelId
        if (chosen || self.referencedModels().has(modelId)) {
          return yield* refused(
            409,
            "conflict",
            "Disable the model and wait for runtime reconciliation before uninstalling."
          )
        }
        return yield* self.unlink(spec, saved)
      })
    ).pipe(Effect.mapError(asFailure))
  }

  /**
   * Cancels the running install of this model. The partial stays on disk, where it counts as used space until
   * the install is resumed. A cancel sent again, or as the install ended, answers with how it ended.
   */
  readonly cancel = Effect.fnUntraced(
    { self: this },
    function* (modelId: string, actor: Actor) {
      const op = yield* this.stopInstall(modelId)
      yield* this.audit("cancel", modelId, actor)
      return op
    },
    Effect.uninterruptible
  )

  private stopInstall(modelId: string): Effect.Effect<Operation, Refused> {
    const self = this
    return Effect.gen(function* () {
      const m = self.progress
      const cur = m.current
      if (m.installing !== modelId || cur === undefined) {
        const op = m.operations.get(modelId)
        if (op !== undefined) return op
        return yield* refused(409, "conflict", "No installation of this model is running.")
      }
      cur.cancel()
      yield* Deferred.await(cur.done).pipe(Effect.timeoutOption(Duration.millis(CANCEL_WAIT_MS)))
      return (
        m.operations.get(modelId) ?? {
          action: "install",
          state: "cancelled",
          detail: CANCEL_DETAIL,
          downloadedBytes: undefined,
          totalBytes: undefined
        }
      )
    })
  }

  /** Runs effect in the background, in the trace of the request that asked for it, counted until it ends. */
  private background(effect: Effect.Effect<void>): Effect.Effect<void> {
    const { inFlight } = this.progress
    const counted = Effect.withFiber((fiber) => {
      inFlight.add(fiber)
      fiber.addObserver(() => inFlight.delete(fiber))
      return effect
    })
    return Effect.asVoid(Effect.forkDetach(counted, { startImmediately: true }))
  }

  /** What must hold before a download starts, read under the root lease. */
  private precheck(spec: Spec, dir: string) {
    const self = this
    return Effect.gen(function* () {
      const fresh = yield* self.opts.store.loadConfig().pipe(Effect.mapError(asStoreFailure))
      const checksums = safeFile(self.opts.root.dir, join(dir, ".checksums.json"))
      if (Result.isFailure(checksums)) return yield* Effect.fail(checksums.failure)
      const conflict = self.installConflict(fresh, spec, self.heldModels())
      if (conflict !== "") return yield* refused(409, "conflict", conflict)
      const facts = self.inspectModel(spec)
      if (Result.isFailure(facts)) return yield* Effect.fail(facts.failure)
      const download = facts.success.downloadBytes
      if (download === undefined) {
        return yield* refused(400, "invalid_request", "Catalog model lacks authoritative sizes or SHA-256 hashes.")
      }
      const available = storageAt(dir).availableBytes
      if (available === undefined) {
        return yield* refused(409, "storage_unavailable", "Could not determine available storage.")
      }
      // A file that fails verification is deleted before it is downloaded again, so it needs no more space.
      if (available < download) {
        return yield* refused(409, "insufficient_storage", "Insufficient storage for model installation.")
      }
      return { fresh }
    })
  }

  /** Downloads spec's files into dir, keeping the running operation's progress. */
  private download(spec: Spec, dir: string, cfg: Config, running: Operation) {
    const self = this
    return Effect.gen(function* () {
      const allowPrivate = yield* self.opts.store.privateImportsAllowed()
      const progress = new Map<string, number>()
      const kept = new Set(spec.artifacts.map((a) => a.filename))
      for (const a of missingArtifacts(self.opts.root.dir, spec)) kept.delete(a.filename)
      let totalBytes = running.totalBytes ?? 0
      const notes: Array<string> = []
      let detail = running.detail
      const changed = yield* Queue.sliding<void>(1)
      yield* Queue.take(changed).pipe(
        Effect.andThen(Effect.suspend(() => self.progress.persist(false))),
        Effect.forever,
        Effect.forkScoped
      )
      yield* (self.opts.installModel ?? Install.model)(spec, dir, {
        hfToken: cfg.hfToken,
        allowPrivate,
        report: (ev) => {
          if (ev.kind === "note") notes.push(ev.note)
          else detail = ev.kind
          if (ev.kind === "download-progress") {
            progress.set(ev.filename, ev.downloaded)
            // It was here, but failed verification.
            if (kept.delete(ev.filename)) totalBytes += ev.total
          }
          if (ev.kind === "verification-completed" && !kept.has(ev.filename)) {
            for (const a of spec.artifacts)
              if (a.filename === ev.filename) progress.set(ev.filename, a.expectedSizeBytes)
          }
          let sum = 0
          for (const v of progress.values()) sum += v
          self.progress.operations.set(spec.modelId, {
            ...running,
            detail,
            downloadedBytes: sum,
            totalBytes,
            note: notes.join(" ") || undefined
          })
          Queue.offerUnsafe(changed, undefined)
        }
      })
    }).pipe(Effect.scoped)
  }

  /** How an accepted install ended, as its operation reports it. */
  private outcome(spec: Spec, running: Operation, exit: Exit.Exit<void, unknown>, cancelled: boolean): Operation {
    const last = this.progress.operations.get(spec.modelId) ?? running
    if (Exit.isSuccess(exit)) {
      return { ...last, state: "complete", detail: "Installation complete", downloadedBytes: last.totalBytes }
    }
    if (this.progress.stopping) {
      return { ...last, state: "failed", detail: INTERRUPTED_DETAIL, error: { reason: REASON_INTERRUPTED } }
    }
    if (cancelled) return { ...last, state: "cancelled", detail: CANCEL_DETAIL, error: undefined }
    const reason = reasonOfCause(exit.cause) || REASON_UNKNOWN
    const unchecked = checkFailure(exit.cause.reasons.find(Cause.isFailReason)?.error)
    return { ...last, state: "failed", detail: unchecked ?? this.failedInstallDetail(spec), error: { reason } }
  }

  /** Before the operation reads complete, which means ready to use. A failure here doesn't fail the install. */
  private makeUsable(spec: Spec) {
    // An added picture model's family comes from its file, which is only here now.
    const reread =
      spec.origin === "user" && isImageCheckpoint(spec)
        ? Effect.map(loadRoot(this.opts.root.dir), (next) => this.opts.catalog.replace(next)).pipe(
            Effect.mapError(asFailure)
          )
        : Effect.void
    return Effect.andThen(this.enableInstalled(spec), reread).pipe(
      Effect.catch((e) =>
        Effect.logError("Could not make the installed model ready to use.").pipe(
          Effect.annotateLogs({ event: "models.enable-failed", model_id: spec.modelId, error: e.message })
        )
      )
    )
  }

  /**
   * The pre-checks run under the root operation lease, then the download runs in the background; it answers
   * once the install is accepted (or refused).
   */
  private startInstall(spec: Spec): Effect.Effect<Operation, Refused | ManagementFailure> {
    const self = this
    return Effect.gen(function* () {
      const m = self.progress
      const done = yield* Deferred.make<void>()
      const admitted = yield* Deferred.make<void, Refused | ManagementFailure>()
      let cancelled = false
      let work: Fiber.Fiber<void, unknown> | undefined
      const installing: Installing = {
        modelId: spec.modelId,
        done,
        cancel: () => {
          cancelled = true
          work?.interruptUnsafe()
        }
      }
      m.installing = spec.modelId
      m.current = installing
      let running: Operation = {
        action: "install",
        state: "running",
        detail: "Preparing installation",
        downloadedBytes: 0,
        totalBytes: undefined
      }
      let accepted = false
      const dir = self.opts.root.modelsDir(spec.kind)

      const accept = Effect.gen(function* () {
        const { fresh } = yield* self.precheck(spec, dir)
        const missing = missingArtifacts(self.opts.root.dir, spec)
        running = { ...running, totalBytes: totalArtifactBytes({ ...spec, artifacts: missing }) }
        m.operations.set(spec.modelId, running)
        yield* m.persist(true)
        accepted = true
        yield* Deferred.succeed(admitted, undefined)
        return fresh
      })

      // A cancel must not cut the lease and checks short: the fiber starts uninterruptible (a cancel before it
      // starts, or while it waits for the lease, is held back) and only the download is interruptible.
      const leased = withOperation(
        self.opts.root.dir,
        "install model",
        accept.pipe(Effect.flatMap((fresh) => Effect.interruptible(self.download(spec, dir, fresh, running))))
      )

      const job = Effect.gen(function* () {
        work = yield* Effect.forkChild(leased, { uninterruptible: true })
        if (cancelled) yield* Fiber.interrupt(work)
        const exit = yield* Fiber.await(work)
        if (Exit.isSuccess(exit)) yield* self.makeUsable(spec)
        if (Exit.isSuccess(exit) || accepted) {
          m.operations.set(spec.modelId, self.outcome(spec, running, exit, cancelled))
        }
        if (accepted) yield* m.persist(true)
        m.installing = ""
        if (m.current === installing) m.current = undefined
        yield* Deferred.succeed(done, undefined)
        if (!accepted) {
          const failure = Exit.isFailure(exit) ? exit.cause.reasons.find(Cause.isFailReason) : undefined
          yield* Deferred.fail(admitted, asFailure(failure !== undefined ? failure.error : "install refused"))
        }
      })
      yield* self.background(
        job.pipe(
          Effect.ensuring(
            Effect.andThen(
              Deferred.succeed(done, undefined),
              Deferred.fail(admitted, new ManagementFailure({ cause: "the install ended before it was accepted" }))
            )
          )
        )
      )

      const admission = yield* Effect.result(Deferred.await(admitted))
      if (Result.isFailure(admission)) {
        m.installing = ""
        return yield* Effect.fail(admission.failure)
      }
      return running
    })
  }

  /** Waits for an accepted install to settle. Call it after the server stopped admitting requests. */
  idle(): Effect.Effect<void> {
    return Fiber.awaitAll([...this.progress.inFlight]).pipe(Effect.asVoid)
  }

  /**
   * Lets an accepted install finish within grace, then interrupts it; the interruption is recorded, and the
   * partial download stays for the next install to resume.
   */
  stop(graceMs: number): Effect.Effect<void> {
    const self = this
    return Effect.gen(function* () {
      const settled = yield* self.idle().pipe(Effect.timeoutOption(Duration.millis(graceMs)))
      if (settled._tag === "Some") return
      self.progress.stopping = true
      self.progress.current?.cancel()
      yield* self.idle()
    })
  }
}

const asStoreFailure = (e: unknown) => new ManagementFailure({ cause: e })
