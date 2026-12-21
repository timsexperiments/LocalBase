// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Model management for one gateway (internal/gateway/admin/models management.go): the catalog with
 * install state, and install, uninstall, enable, disable, activate and cancel. One install runs at a
 * time in the background; GET reports its progress. "active" means the persisted default, not a
 * resident runtime. The routes are in the files beside this one; they take a {@link Handler}.
 */
import { Cause, Context, Deferred, Duration, Effect, Exit, Fiber, Result } from "effect"
import type { HttpServerRequest, HttpServerResponse } from "effect/http"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import type { Principal } from "../../../auth/auth.ts"
import type { Catalog } from "../../../catalog/catalog.ts"
import type { Spec } from "../../../catalog/spec.ts"
import { activateFirstInstall, canBeDefaultLlm, ineligible } from "../../../conf/conf.ts"
import * as Install from "../../../install/install.ts"
import { REASON_INTERRUPTED, REASON_UNKNOWN, reasonOfCause } from "../../../install/reason.ts"
import { LeaseError, OperationBusyError, withOperation } from "../../../lease/lease.ts"
import type { Library } from "../../../library/library.ts"
import type { Controller } from "../../../memory/controller.ts"
import type { Request as PlacementRequest } from "../../../placement/placement.ts"
import type { Root } from "../../../root/root.ts"
import type { LLM } from "../../../runtime/llm.ts"
import type { Service } from "../../../runtime/service.ts"
import { FileSystemError, readOwnedRegular, warnRefusedWrite, writePrivateAtomic } from "../../../safefile/safefile.ts"
import { cloneConfig, type Config } from "../../../store/config.ts"
import type { ReadError } from "../../../store/errors.ts"
import type { Store } from "../../../store/handle.ts"
import { principalFrom } from "../../httpx/principal.ts"
import {
  asFailure,
  type Checked,
  ManagementFailure,
  MgmtError,
  SHA256_RE,
  safeFile,
  type Storage,
  storageAt
} from "./files.ts"

/** The runtimes model management reads and unloads (runtime.Set). */
export interface Runtimes {
  readonly llm: LLM
  readonly stt?: Service | undefined
  readonly tts?: Service | undefined
  readonly image?: Service | undefined
  readonly video?: Service | undefined
}

/** The stored placement choice of this device (runtime.HostPlacement's DeviceID and Request). */
export interface Placement {
  readonly deviceId: string
  /** The stored choice for a model, layers left out when they are NULL; auto when there is none. */
  request(modelId: string): Effect.Effect<PlacementRequest>
}

/** The stored placement of deviceId in store, as HostPlacement.Request reads it. */
export const storedPlacement = (store: Pick<Store, "placement">, deviceId: string): Placement => ({
  deviceId,
  request: (modelId) =>
    Effect.map(Effect.result(store.placement(modelId, deviceId)), (r): PlacementRequest => {
      const p = Result.isSuccess(r) ? r.success : undefined
      if (p === undefined) return { mode: "auto" }
      return {
        mode: p.mode,
        ...(p.cpuMoeLayers !== undefined ? { cpuMoeLayers: p.cpuMoeLayers } : {}),
        ...(p.gpuLayers !== undefined ? { gpuLayers: p.gpuLayers } : {})
      }
    })
})

type Req = HttpServerRequest.HttpServerRequest

/** What a Handler needs from the gateway (Options). */
export interface Options {
  readonly store: Store
  readonly root: Root
  readonly catalog: Catalog
  /** undefined: no placement routes (Go's nil Placement). */
  readonly placement?: Placement | undefined
  readonly memory?: Controller | undefined
  readonly memoryGb: number
  readonly runtimes: Runtimes
  /** undefined: no imports or backend selections. */
  readonly library?: Library | undefined
  /**
   * Applies what only this process has (the environment, serve's flags) to a saved configuration;
   * undefined applies nothing.
   */
  readonly overrides?: ((c: Config) => void) | undefined
  /** Who a request is from (default: the principal the gateway's auth resolved). */
  readonly caller?: Effect.Effect<Principal, never, Req> | undefined
  /** Whether a request is this machine's CLI with the instance token (default: never). */
  readonly localCli?: Effect.Effect<boolean, never, Req> | undefined
  /** A request's actor for the audit record. */
  readonly auditActor?: Effect.Effect<{ readonly kind: string; readonly id: string }, never, Req> | undefined
  /** An imported model's task ("" when there is none). */
  readonly importedTask?: ((id: string) => Effect.Effect<string, unknown>) | undefined
  /** Reports reads that failed; the headers to answer with (default: {@link reportReads}). */
  readonly reportReads?: ((problems: ReadonlyArray<ReadError>) => Effect.Effect<Record<string, string>>) | undefined
  /** Answers /_localbase/models/{id}/admission. */
  readonly admissionApi?: ((id: string) => Effect.Effect<HttpServerResponse.HttpServerResponse, never, Req>) | undefined
  /** How long an unload waits for in-flight requests; 0 or undefined is UNLOAD_WAIT_MS. */
  readonly unloadWaitMs?: number | undefined
  /**
   * What downloads a model (tests: a stand-in that reports progress, waits or fails); undefined is
   * install.model.
   */
  readonly installModel?: ((spec: Spec, dir: string, o: Install.Options) => Effect.Effect<unknown, unknown>) | undefined
}

/**
 * The gateway's reportReads: each failed read logged, and the kinds named in X-Localbase-Warning.
 */
export const reportReads = (problems: ReadonlyArray<ReadError>): Effect.Effect<Record<string, string>> =>
  Effect.gen(function* () {
    const kinds: Array<string> = []
    for (const p of problems) {
      if (!kinds.includes(p.kind)) kinds.push(p.kind)
      yield* Effect.logError("A listing is missing something it couldn't read.").pipe(
        Effect.annotateLogs({ event: "models.read-failed", step: p.step, error: p.message })
      )
    }
    return kinds.length > 0 ? { "x-localbase-warning": kinds.join(", ") } : {}
  })

/** One model's operation (mgmtOperation). */
export interface Operation {
  readonly action: string
  /** running | complete | failed | cancelled */
  readonly state: string
  readonly detail: string
  readonly downloadedBytes: number | undefined
  readonly totalBytes: number | undefined
  /** Why a failed install failed (an install reason); detail stays the sentence it was. */
  readonly error?: { readonly reason: string } | undefined
}

/** mgmtOperation's JSON. */
export const operationJson = (op: Operation) => ({
  action: op.action,
  state: op.state,
  detail: op.detail,
  downloadedBytes: op.downloadedBytes ?? null,
  totalBytes: op.totalBytes ?? null,
  error: op.error === undefined ? undefined : { reason: op.error.reason }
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

/** What is known of a model's files (mgmtFacts). */
export interface Facts {
  readonly installed: boolean
  readonly installedBytes: number
  /** The download's size; undefined when the catalog lacks authoritative sizes or hashes. */
  readonly downloadBytes: number | undefined
}

/** The install running now. */
interface Installing {
  readonly modelId: string
  /** Cancels it: by a person (cancel) or by a shutdown. */
  cancel: () => void
  readonly done: Deferred.Deferred<void>
}

/** The operations and the one install (management). */
class Management {
  readonly operations = new Map<string, Operation>()
  installing = ""
  current: Installing | undefined = undefined
  readonly inFlight = new Set<Fiber.Fiber<unknown, unknown>>()
  /** The gateway is stopping: a cancelled install was interrupted, not cancelled by a person. */
  stopping = false
  saved = 0

  /** "" for a handler without a root: nothing is kept. */
  constructor(readonly path: string) {}

  /** The operations as written, ids sorted as Go writes a map's keys. */
  text(): string {
    const ids = [...this.operations.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    const ops = ids.map((id) => `${JSON.stringify(id)}:${opText(this.operations.get(id)!)}`) // ids from the map
    return `{"operations":{${ops.join(",")}},"version":1}`
  }

  /** persist: the operations written (progress at most every two seconds). */
  persist(force: boolean): Effect.Effect<void> {
    if (this.path === "" || (!force && Date.now() - this.saved < PERSIST_EVERY_MS)) return Effect.void
    this.saved = Date.now()
    const path = this.path
    const text = this.text()
    return Effect.gen(function* () {
      try {
        fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      } catch {
        return
      }
      const r = yield* Effect.result(writePrivateAtomic(path, text))
      if (Result.isFailure(r)) yield* warnRefusedWrite(r.failure)
    })
  }
}

const opText = (op: Operation): string => {
  // encode is not imported here to keep the file's own text: the same shape as operationJson.
  const parts = [
    `"action":${JSON.stringify(op.action)}`,
    `"state":${JSON.stringify(op.state)}`,
    `"detail":${JSON.stringify(op.detail)}`,
    `"downloadedBytes":${op.downloadedBytes ?? "null"}`,
    `"totalBytes":${op.totalBytes ?? "null"}`
  ]
  if (op.error !== undefined) parts.push(`"error":{"reason":${JSON.stringify(op.error.reason)}}`)
  return "{" + parts.join(",") + "}"
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined)
const str = (v: unknown): string => (typeof v === "string" ? v : "")

/** A saved operation, as json.Unmarshal reads mgmtOperation; undefined for null. */
const savedOperation = (v: unknown): Operation | undefined => {
  if (!isRecord(v)) return undefined
  const e = v["error"]
  return {
    action: str(v["action"]),
    state: str(v["state"]),
    detail: str(v["detail"]),
    downloadedBytes: num(v["downloadedBytes"]),
    totalBytes: num(v["totalBytes"]),
    error: isRecord(e) ? { reason: str(e["reason"]) } : undefined
  }
}

/** Model management, discovery, imports and the /_localbase/models routes for one gateway. */
export class Handler {
  private constructor(
    readonly opts: Options,
    /** @internal */ readonly mgmt: Management,
    private readonly context: Context.Context<never>
  ) {}

  /**
   * NewHandler: model management for o, with the operations a previous gateway left under its root.
   * An install that was running then is recorded as interrupted.
   */
  static make(o: Options): Effect.Effect<Handler> {
    return Effect.gen(function* () {
      const rootDir = o.root.dir
      const m = new Management(rootDir === "" ? "" : join(rootDir, "runtime", "model-operations.json"))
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
        if (isRecord(saved) && saved["version"] === 1) {
          const ops = saved["operations"]
          for (const [id, v] of Object.entries(isRecord(ops) ? ops : {})) {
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
      return new Handler(o, m, yield* Effect.context<never>())
    })
  }

  /** The caller of the request being answered. */
  get caller(): Effect.Effect<Principal, never, Req> {
    return this.opts.caller ?? principalFrom
  }

  get llm(): LLM {
    return this.opts.runtimes.llm
  }

  private services(): Array<Service | undefined> {
    const r = this.opts.runtimes
    return [r.stt, r.tts, r.image]
  }

  /** The operation recorded for a model (a copy), if any. */
  operation(modelId: string): Operation | undefined {
    return this.mgmt.operations.get(modelId)
  }

  artifactPaths(spec: Spec): Array<string> {
    return spec.artifacts.map((a) => join(this.opts.root.modelsDir(spec.kind), a.filename))
  }

  /** inspectModel: what is on disk of a model, and whether its download size is authoritative. */
  inspectModel(spec: Spec): Checked<Facts> {
    let installed = true
    let installedBytes = 0
    let authoritative = spec.artifacts.length > 0
    let total = 0
    for (const a of spec.artifacts) {
      const path = join(this.opts.root.modelsDir(spec.kind), a.filename)
      const info = safeFile(this.opts.root.dir, path)
      if (Result.isFailure(info)) return Result.fail(info.failure)
      const partial = safeFile(this.opts.root.dir, path + ".partial")
      if (Result.isFailure(partial)) return Result.fail(partial.failure)
      if (info.success !== undefined) installedBytes += info.success.size
      if (partial.success !== undefined) installedBytes += partial.success.size
      installed = installed && info.success !== undefined && info.success.size === a.expectedSizeBytes
      if (a.expectedSizeBytes <= 0 || !SHA256_RE.test(a.sha256)) authoritative = false
      else total += a.expectedSizeBytes
    }
    return Result.succeed({ installed, installedBytes, downloadBytes: authoritative ? total : undefined })
  }

  /** referencedModels: the models a runtime holds or is switching to. */
  referencedModels(): Set<string> {
    const out = new Set<string>()
    const id = this.llm.snapshot().modelId
    if (id !== "") out.add(id)
    for (const svc of this.services()) {
      const running = svc?.running() ?? ""
      if (running !== "") out.add(running)
    }
    return out
  }

  /**
   * heldModels: the models a runtime has loaded or is loading now. A configured default that is not
   * loaded is not among them, unlike referencedModels.
   */
  heldModels(): Set<string> {
    const out = new Set<string>(this.llm.loadedOrLoading())
    for (const svc of this.services()) {
      const running = svc?.running() ?? ""
      if (running !== "") out.add(running)
    }
    return out
  }

  /**
   * installConflict: why installing spec could disturb a model in use: a runtime holds one of its
   * files, or a selected or active model that could be loaded at any moment shares them. A selected
   * model with files missing cannot be loaded, so it blocks nothing.
   */
  installConflict(cfg: Config, spec: Spec, held: ReadonlySet<string>): string {
    const targets = new Set(this.artifactPaths(spec))
    for (const other of this.opts.catalog.all()) {
      const overlaps = other.modelId === spec.modelId || this.artifactPaths(other).some((p) => targets.has(p))
      if (!overlaps) continue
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
   * mayBeInstalled: true unless the model is known to have files missing; a model that cannot be
   * inspected counts as installed, which refuses the install.
   */
  mayBeInstalled(spec: Spec): boolean {
    const f = this.inspectModel(spec)
    return Result.isFailure(f) || f.success.installed
  }

  /** missingFiles: true only when the model is known not to be installed. */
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

  /** failedInstallDetail: a failed install's sentence. */
  failedInstallDetail(spec: Spec): string {
    return this.partialKept(spec) ? `${FAILED_DETAIL} ${PARTIAL_KEPT_DETAIL}` : FAILED_DETAIL
  }

  /** partialKept: whether a failed install left a part of any of a model's files. */
  partialKept(spec: Spec): boolean {
    return spec.artifacts.some((a) => {
      const info = safeFile(this.opts.root.dir, join(this.opts.root.modelsDir(spec.kind), a.filename) + ".partial")
      return Result.isSuccess(info) && info.success !== undefined && info.success.size > 0
    })
  }

  /**
   * updateConfig: applies a change to the stored configuration under the root operation lease and
   * hands it to the runtimes, with this process's overrides applied after saving, so that they are
   * not saved.
   */
  updateConfig<E>(fn: (c: Config) => Result.Result<void, E>): Effect.Effect<void, E | ManagementFailure> {
    const self = this
    return withOperation(
      this.opts.root.dir,
      "update runtime configuration",
      Effect.gen(function* () {
        const cur = yield* self.opts.store.loadConfig().pipe(Effect.mapError(asStoreFailure))
        const next = cloneConfig(cur)
        const changed = fn(next)
        if (Result.isFailure(changed)) return yield* Effect.fail(changed.failure)
        yield* self.opts.store.saveConfig(next).pipe(Effect.mapError(asStoreFailure))
        self.opts.overrides?.(next)
        self.llm.setConfig(next)
      })
    ).pipe(Effect.mapError((e) => (isLeaseFailure(e) ? new ManagementFailure({ cause: e }) : e)))
  }

  /** activateFirstInstall: a freshly installed chat model becomes the default when the current one can't run. */
  activateFirstInstall(spec: Spec): Effect.Effect<void, ManagementFailure> {
    return this.updateConfig((c) => {
      activateFirstInstall(c, spec, this.opts.catalog, (other) => !this.missingFiles(other))
      return Result.succeed(undefined)
    })
  }

  /** The catalog with install state, and the storage of the root (readManagement). */
  readManagement(): { readonly storage: Storage; readonly entries: Array<Record<string, unknown>> } {
    const cfg = this.llm.config()
    const held = this.heldModels()
    const installing = this.mgmt.installing
    const entries: Array<Record<string, unknown>> = []
    for (const spec of this.opts.catalog.all()) {
      if (spec.qualificationState === "experimental" && !cfg.allowExperimental) continue
      let reason = ""
      let facts: Facts = { installed: false, installedBytes: 0, downloadBytes: undefined }
      let err: MgmtError | ManagementFailure | undefined
      const inspected = this.inspectModel(spec)
      if (Result.isFailure(inspected)) {
        err = inspected.failure // as TS: not installed, nothing counted
      } else {
        facts = inspected.success
        const checksums = safeFile(this.opts.root.dir, join(this.opts.root.modelsDir(spec.kind), ".checksums.json"))
        if (Result.isFailure(checksums)) err = checksums.failure
      }
      if (err !== undefined) reason = err instanceof MgmtError ? err.message : "Could not inspect model storage."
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
      const op = this.mgmt.operations.get(spec.modelId)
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

  /** runManagement: one management action, accepted or refused. */
  runManagement(modelId: string, action: string): Effect.Effect<Operation, MgmtError | ManagementFailure> {
    const self = this
    return Effect.gen(function* () {
      const spec = self.opts.catalog.byId(modelId)
      if (spec === undefined)
        return yield* new MgmtError({ code: "invalid_request", message: "Unknown catalog model." })
      if (self.mgmt.installing !== "") {
        return yield* new MgmtError({ code: "conflict", message: "Wait for the current installation to finish." })
      }
      const cfg = self.llm.config()
      const kind = spec.kind
      if (action === "install" || action === "enable" || action === "activate") {
        const reason = ineligible(spec, cfg.allowExperimental)
        if (reason !== "") return yield* new MgmtError({ code: "invalid_request", message: reason })
      }
      const done: Operation = {
        action,
        state: "complete",
        detail: "Complete",
        downloadedBytes: undefined,
        totalBytes: undefined
      }
      if (action === "install") return yield* self.startInstall(spec)
      if (action === "uninstall") {
        yield* self.uninstall(spec)
      } else {
        yield* self.updateConfig((c): Checked<void> => {
          const selected = c.selected[kind] ?? []
          if (action === "enable" || action === "activate") {
            const f = self.inspectModel(spec)
            if (Result.isFailure(f)) return Result.fail(f.failure)
            if (!f.success.installed) {
              return Result.fail(new MgmtError({ code: "conflict", message: "Install the model first." }))
            }
          }
          switch (action) {
            case "activate":
              // One idempotent call: an installed model needs no enable first.
              if (!selected.includes(modelId)) c.selected[kind] = [...selected, modelId]
              c.active[kind] = modelId
              break
            case "enable":
              if (!selected.includes(modelId)) c.selected[kind] = [...selected, modelId]
              break
            case "disable":
              if (c.active[kind] === modelId) {
                if (kind === "llm") {
                  return Result.fail(new MgmtError({ code: "conflict", message: self.disableDefaultMessage(spec) }))
                }
                c.active[kind] = ""
              }
              c.selected[kind] = selected.filter((id) => id !== modelId)
          }
          return Result.succeed(undefined)
        })
      }
      self.mgmt.operations.set(modelId, done)
      yield* self.mgmt.persist(true)
      return done
    })
  }

  /** Removes a model's files that no other catalog model shares, under the root lease. */
  private uninstall(spec: Spec): Effect.Effect<void, MgmtError | ManagementFailure> {
    const self = this
    const modelId = spec.modelId
    const kind = spec.kind
    return withOperation(
      this.opts.root.dir,
      "uninstall model",
      Effect.gen(function* () {
        const fresh = yield* self.opts.store.loadConfig().pipe(Effect.mapError(asStoreFailure))
        if (
          (fresh.selected[kind] ?? []).includes(modelId) ||
          fresh.active[kind] === modelId ||
          self.referencedModels().has(modelId)
        ) {
          return yield* new MgmtError({
            code: "conflict",
            message: "Disable the model and wait for runtime reconciliation before uninstalling."
          })
        }
        const shared = new Set<string>()
        for (const other of self.opts.catalog.all()) {
          if (other.modelId === modelId) continue
          for (const p of self.artifactPaths(other)) {
            shared.add(p)
            shared.add(p + ".partial")
          }
        }
        const present: Array<string> = []
        for (const p of self.artifactPaths(spec)) {
          for (const t of [p, p + ".partial"]) {
            if (shared.has(t) || present.includes(t)) continue
            const info = safeFile(self.opts.root.dir, t)
            if (Result.isFailure(info)) return yield* Effect.fail(info.failure)
            if (info.success !== undefined) present.push(t)
          }
        }
        for (const p of present) {
          yield* Effect.try({ try: () => fs.unlinkSync(p), catch: (e) => new ManagementFailure({ cause: e }) })
        }
      })
    ).pipe(Effect.mapError(asFailure))
  }

  /**
   * stopInstall: cancels the running install of this model. The partial stays on disk, where it
   * counts as used space until the install is resumed. A cancel sent again, or as the install ended,
   * answers with how it ended, so a retry is safe.
   */
  stopInstall(modelId: string): Effect.Effect<Operation, MgmtError> {
    const self = this
    return Effect.gen(function* () {
      const m = self.mgmt
      const cur = m.current
      if (m.installing !== modelId || cur === undefined) {
        const op = m.operations.get(modelId)
        if (op !== undefined) return op
        return yield* new MgmtError({ code: "conflict", message: "No installation of this model is running." })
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

  /** Runs effect in the background, in the handler's context, counted until it ends. */
  private background(effect: Effect.Effect<unknown>): void {
    const fiber = Effect.runForkWith(this.context)(effect)
    this.mgmt.inFlight.add(fiber)
    fiber.addObserver(() => this.mgmt.inFlight.delete(fiber))
  }

  /**
   * startInstall: the pre-checks run under the root operation lease, then the download runs in the
   * background; it answers once the install is accepted (or refused).
   */
  startInstall(spec: Spec): Effect.Effect<Operation, MgmtError | ManagementFailure> {
    const self = this
    return Effect.gen(function* () {
      const m = self.mgmt
      const done = yield* Deferred.make<void>()
      const admitted = yield* Deferred.make<void, MgmtError | ManagementFailure>()
      let cancelled = false
      let work: Fiber.Fiber<void, unknown> | undefined
      const installing: Installing = {
        modelId: spec.modelId,
        done,
        cancel: () => {
          cancelled = true
          if (work !== undefined) Effect.runFork(Fiber.interrupt(work))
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

      const prechecks = Effect.gen(function* () {
        const fresh = yield* self.opts.store.loadConfig().pipe(Effect.mapError(asStoreFailure))
        const checksums = safeFile(self.opts.root.dir, join(dir, ".checksums.json"))
        if (Result.isFailure(checksums)) return yield* Effect.fail(checksums.failure)
        const conflict = self.installConflict(fresh, spec, self.heldModels())
        if (conflict !== "") return yield* new MgmtError({ code: "conflict", message: conflict })
        const facts = self.inspectModel(spec)
        if (Result.isFailure(facts)) return yield* Effect.fail(facts.failure)
        const download = facts.success.downloadBytes
        if (download === undefined) {
          return yield* new MgmtError({
            code: "invalid_request",
            message: "Catalog model lacks authoritative sizes or SHA-256 hashes."
          })
        }
        const available = storageAt(dir).availableBytes
        if (available === undefined) {
          return yield* new MgmtError({
            code: "storage_unavailable",
            message: "Could not determine available storage."
          })
        }
        // Reserve the full download even for present artifacts: verification may replace them.
        if (available < download) {
          return yield* new MgmtError({
            code: "insufficient_storage",
            message: "Insufficient storage for model installation."
          })
        }
        running = { ...running, totalBytes: download }
        m.operations.set(spec.modelId, running)
        yield* m.persist(true)
        accepted = true
        yield* Deferred.succeed(admitted, undefined)
        return fresh
      })

      const downloadAll = (fresh: Config) =>
        Effect.gen(function* () {
          const allowPrivate = yield* self.opts.store.privateImportsAllowed()
          const progress = new Map<string, number>()
          yield* (self.opts.installModel ?? Install.model)(spec, dir, {
            hfToken: fresh.hfToken,
            allowPrivate,
            report: (ev) => {
              if (ev.kind === "download-progress") progress.set(ev.filename, ev.downloaded)
              if (ev.kind === "verification-completed") {
                for (const a of spec.artifacts)
                  if (a.filename === ev.filename) progress.set(ev.filename, a.expectedSizeBytes)
              }
              let sum = 0
              for (const v of progress.values()) sum += v
              m.operations.set(spec.modelId, { ...running, detail: ev.kind, downloadedBytes: sum })
              Effect.runForkWith(self.context)(m.persist(false))
            }
          })
        })

      // Go's lease and checks don't read the install's context, so a cancel cuts neither short: the
      // fiber starts uninterruptible (a cancel before it starts, or while it waits for the lease,
      // is held back) and only the download is interruptible, so a cancel ends it as it starts.
      const leased = withOperation(
        self.opts.root.dir,
        "install model",
        prechecks.pipe(Effect.flatMap((fresh) => Effect.interruptible(downloadAll(fresh))))
      )

      const job = Effect.gen(function* () {
        work = yield* Effect.forkChild(leased, { uninterruptible: true })
        if (cancelled) yield* Fiber.interrupt(work)
        const exit = yield* Fiber.await(work)
        // Before the operation reads complete: complete means ready to use. The files are good
        // either way, so a failure here does not fail the install.
        if (Exit.isSuccess(exit)) {
          const activated = yield* Effect.result(self.activateFirstInstall(spec))
          if (Result.isFailure(activated)) {
            yield* Effect.logError("Could not make the installed model the default.").pipe(
              Effect.annotateLogs({
                event: "models.activate-failed",
                model_id: spec.modelId,
                error: activated.failure.message
              })
            )
          }
        }
        const last = m.operations.get(spec.modelId) ?? running
        if (Exit.isSuccess(exit)) {
          m.operations.set(spec.modelId, {
            ...running,
            state: "complete",
            detail: "Installation complete",
            downloadedBytes: running.totalBytes
          })
        } else if (accepted && cancelled && !m.stopping) {
          m.operations.set(spec.modelId, { ...last, state: "cancelled", detail: CANCEL_DETAIL, error: undefined })
        } else if (accepted) {
          m.operations.set(
            spec.modelId,
            m.stopping
              ? { ...last, state: "failed", detail: INTERRUPTED_DETAIL, error: { reason: REASON_INTERRUPTED } }
              : {
                  ...last,
                  state: "failed",
                  detail: self.failedInstallDetail(spec),
                  error: { reason: reasonOfCause(exit.cause) || REASON_UNKNOWN }
                }
          )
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
      self.background(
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

  /** WaitManagementIdle: waits for an accepted install to settle. Call it after the server stopped admitting requests. */
  waitManagementIdle(): Effect.Effect<void> {
    return Fiber.awaitAll([...this.mgmt.inFlight]).pipe(Effect.asVoid)
  }

  /**
   * StopManagement: lets an accepted install finish within grace, then interrupts it; the
   * interruption is recorded, and the partial download stays for the next install to resume.
   */
  stopManagement(graceMs: number): Effect.Effect<void> {
    const self = this
    return Effect.gen(function* () {
      const settled = yield* self.waitManagementIdle().pipe(Effect.timeoutOption(Duration.millis(graceMs)))
      if (settled._tag === "Some") return
      self.mgmt.stopping = true
      self.mgmt.current?.cancel()
      yield* self.waitManagementIdle()
    })
  }
}

const isLeaseFailure = (e: unknown): e is LeaseError | OperationBusyError | FileSystemError =>
  e instanceof LeaseError || e instanceof OperationBusyError || e instanceof FileSystemError

const asStoreFailure = (e: unknown) => new ManagementFailure({ cause: e })
