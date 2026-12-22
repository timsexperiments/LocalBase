// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Imports running in the gateway: the download holds nothing a configuration change or another
 * import needs; only publishing takes the root's operation lease.
 */
import { Cause, Data, Duration, Effect, Exit, Fiber, Option } from "effect"
import * as fs from "node:fs"
import {
  CODE_CANCELLED,
  CODE_TIMED_OUT,
  fetchPlan,
  type Fetched,
  IMPORT_DEADLINE_MS,
  importedDir,
  marshalProgress,
  marshalPlan,
  type Plan,
  type Progress,
  RefusedError,
  removeStaging,
  type Result as Imported
} from "../acquire/acquire.ts"
import { progress as makeProgress } from "../acquire/plan.ts"
import { type Selection, selectionCodec } from "../backends/routing.ts"
import { marshal } from "../models/json.ts"
import { type Model, modelCodec } from "../models/model.ts"
import { boundedText } from "../obs/event.ts"
import { OperationBusyError, withOperation } from "../lease/lease.ts"
import { newId } from "../root/root.ts"
import { FileSystemError } from "../safefile/safefile.ts"
import { IMPORT_DEADLINE_KEY, IMPORT_MAX_UNKNOWN_KEY } from "../store/settings.ts"
import type { Library } from "./library.ts"
import { errorText } from "../shared/errors.ts"

/** Bounds downloads running at once. */
export const MAX_ACTIVE_IMPORTS = 4
/** How many finished jobs stay readable. */
export const KEPT_FINISHED_IMPORTS = 64

/** ErrImportsBusy. */
export class ImportsBusyError extends Data.TaggedError("ImportsBusyError")<{}> {
  override get message(): string {
    return "Too many imports are running. Wait for one to finish, or cancel one."
  }
}

/** ErrImportRunning. */
export class ImportRunningError extends Data.TaggedError("ImportRunningError")<{}> {
  override get message(): string {
    return "This model is already being imported."
  }
}

/** An import took longer than the root allows. What it downloaded stays, to resume. */
export class ImportTimedOutError extends Data.TaggedError("ImportTimedOutError")<{}> {
  override get message(): string {
    return "The import took too long and was stopped."
  }
}

/** How taking the root fails: what lease.withOperation fails with, apart from the work's own failure. */
export type LeaseFailure = Effect.Error<ReturnType<typeof withOperation<void, never, never>>>

/** An import running in the gateway. Its fields never contain header values, tokens or signed URLs. */
export interface Job {
  readonly id: string
  /** running | done | failed | cancelled */
  readonly state: string
  readonly progress: Progress
  readonly error: string
  /** What happened, when it wasn't a failure. */
  readonly detail: string
  /** A stable code when there is one. */
  readonly errorCode: string
  readonly model: Model | undefined
  readonly selection: Selection | undefined
  /** Unix milliseconds. */
  readonly started: number
  readonly plan: Plan
}

interface Running extends Job {
  state: string
  progress: Progress
  error: string
  detail: string
  errorCode: string
  model: Model | undefined
  selection: Selection | undefined
  /** By a person, not by a shutdown. */
  cancelled: boolean
  work: Fiber.Fiber<unknown, unknown> | undefined
  done: Fiber.Fiber<void, never> | undefined
}

/** time.Time's JSON: RFC 3339 with the local offset (milliseconds, trailing zeros dropped). */
const rfc3339 = (ms: number): string => {
  const d = new Date(ms)
  const off = -d.getTimezoneOffset()
  const pad = (n: number, w = 2) => String(Math.trunc(Math.abs(n))).padStart(w, "0")
  const frac = d.getMilliseconds() === 0 ? "" : "." + pad(d.getMilliseconds(), 3).replace(/0+$/, "")
  const zone = off === 0 ? "Z" : `${off < 0 ? "-" : "+"}${pad(off / 60)}:${pad(off % 60)}`
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${frac}${zone}`
  )
}

/** A job as it is written to JSON. */
export const marshalJob = (j: Job): string => {
  let out = `{"id":${JSON.stringify(j.id)},"state":${JSON.stringify(j.state)},"progress":${marshalProgress(j.progress)}`
  if (j.error !== "") out += `,"error":${JSON.stringify(j.error)}`
  if (j.detail !== "") out += `,"detail":${JSON.stringify(j.detail)}`
  if (j.errorCode !== "") out += `,"errorCode":${JSON.stringify(j.errorCode)}`
  if (j.model !== undefined) out += `,"model":${marshal(j.model, modelCodec)}`
  if (j.selection !== undefined) out += `,"selection":${marshal(j.selection, selectionCodec)}`
  return out + `,"started":${JSON.stringify(rfc3339(j.started))},"plan":${marshalPlan(j.plan)}}`
}

/**
 * What a library's tests change: how an import takes the root, how long it waits between tries,
 * and the steps of publishing. The empty object is how the package runs.
 */
export interface Hooks {
  /** Takes the root (tests: one that is busy, or watched); undefined is lease.withOperation. */
  withLease?: <A, E>(dir: string, op: string, fn: Effect.Effect<A, E>) => Effect.Effect<A, E | LeaseFailure>
  /** How long an import waits for a busy root between tries; undefined is a second. */
  retryEveryMs?: number
  /** Marks the steps of publishing, for a test to end the process there. */
  publish?: (step: string) => void
  /** Bounds an import when the root sets none; undefined is acquire's IMPORT_DEADLINE_MS. */
  deadlineMs?: number
}

const TIMED_OUT =
  "The import took too long and was stopped. Try again to resume it. Whoever runs this LocalBase can allow longer."

/** The imports of one library. */
export class Jobs {
  hooks: Hooks = {}
  private readonly byId = new Map<string, Running>()

  constructor(private readonly l: Library) {}

  private lease<A, E>(fn: Effect.Effect<A, E>): Effect.Effect<A, E | LeaseFailure> {
    return this.hooks.withLease !== undefined
      ? this.hooks.withLease(this.l.root.dir, "install model", fn)
      : withOperation(this.l.root.dir, "install model", fn)
  }

  private mark(step: string): void {
    this.hooks.publish?.(step)
  }

  /**
   * Runs fn holding the root, retrying while something else holds it. By this point a download may
   * have taken hours, and something else holding the root for a while is no reason to fail it. The
   * wait can be interrupted; fn itself runs to its end.
   */
  private underLease<A, E>(fn: Effect.Effect<A, E>): Effect.Effect<A, E | LeaseFailure> {
    const self = this
    return Effect.gen(function* () {
      for (;;) {
        const r = yield* Effect.exit(self.lease(Effect.uninterruptible(fn)))
        if (Exit.isSuccess(r)) return r.value
        const err = r.cause.reasons.find(Cause.isFailReason)
        if (!(err !== undefined && err.error instanceof OperationBusyError)) return yield* r
        yield* Effect.sleep(Duration.millis(self.hooks.retryEveryMs ?? 1000))
      }
    })
  }

  /**
   * Removes files under an imported model's directory that nothing records. A process killed
   * between moving the files into place and recording them leaves those. They are never reused:
   * another source may be importing the id now. Hold the root.
   */
  reclaim(id: string) {
    const l = this.l
    return Effect.gen(function* () {
      const dest = importedDir(l.root.dir, id)
      if (!fs.existsSync(dest)) return
      const recorded = yield* l.store.importedModels()
      // a real model: fetch and publish refuse to replace it
      if (recorded.some((m) => m.id === id)) return
      // os.RemoveAll's error is the import's
      yield* Effect.try({
        try: () => fs.rmSync(dest, { recursive: true, force: true }),
        catch: (e) => FileSystemError.from(dest, e)
      })
    })
  }

  /** PrepareImport clears what an earlier crash left of this import. Call it before fetching. */
  prepareImport(plan: Plan) {
    if (!fs.existsSync(importedDir(this.l.root.dir, plan.id))) return Effect.void
    return this.underLease(this.reclaim(plan.id))
  }

  /**
   * PublishImport moves a fetched import into place and records it, holding the root across both,
   * so a model is listed only once its files are all there. Once the files are in place it
   * finishes: an interruption from then on would leave them. done hears of the finished import.
   */
  publishImport(
    fetched: Fetched,
    plan: Plan,
    backend: string,
    done: (res: Imported, sel: Selection) => void = () => {}
  ) {
    const self = this
    return this.underLease(
      Effect.gen(function* () {
        yield* self.reclaim(plan.id)
        self.mark("before-publish")
        const result = yield* fetched.publish
        self.mark("after-publish")
        const selection = yield* self.l.saveImport(result, backend)
        self.mark("after-record")
        done(result, selection)
        return { result, selection }
      })
    )
  }

  /**
   * ImportLimits gives a plan the limits this root sets, and says how long (ms) the import may run.
   * A value that can't be read counts as unset, so the defaults hold.
   */
  importLimits(plan: Plan): Effect.Effect<number> {
    const self = this
    return Effect.gen(function* () {
      const unknown = yield* self.l.store.settingInt(IMPORT_MAX_UNKNOWN_KEY)
      if (unknown !== undefined) plan.maxUnknownBytes = unknown * 2 ** 30
      const hours = yield* self.l.store.settingInt(IMPORT_DEADLINE_KEY)
      if (hours !== undefined) return hours * 3_600_000
      return self.hooks.deadlineMs ?? IMPORT_DEADLINE_MS
    })
  }

  /** Forgets the oldest finished jobs. */
  trim(): void {
    while (this.byId.size > KEPT_FINISHED_IMPORTS) {
      let oldest: Running | undefined
      for (const j of this.byId.values()) {
        if (j.state !== "running" && (oldest === undefined || j.started < oldest.started)) oldest = j
      }
      if (oldest === undefined) return
      this.byId.delete(oldest.id)
    }
  }

  /** Adds a finished job as it is (tests). */
  remember(job: Job): void {
    this.byId.set(job.id, { ...job, cancelled: false, work: undefined, done: undefined })
  }

  /** The jobs kept, by id (tests). */
  ids(): Array<string> {
    return [...this.byId.keys()]
  }

  /** Downloads, publishes and records an import; finished hears of it as soon as it is recorded. */
  private import(
    plan: Plan,
    backend: string,
    progress: (p: Progress) => void,
    finished: (result: Imported, selection: Selection) => void
  ) {
    const self = this
    return Effect.gen(function* () {
      yield* self.prepareImport(plan)
      const fetched = yield* fetchPlan(self.l.root.dir, plan, progress)
      return yield* self.publishImport(fetched, plan, backend, finished)
    })
  }

  /** Runs an import in the caller's fiber, within the root's deadline. */
  importNow(plan: Plan, backend: string, progress: (p: Progress) => void) {
    const self = this
    return Effect.gen(function* () {
      const deadline = yield* self.importLimits(plan)
      // The deadline can pass while a finished import is on its way back.
      let done: { result: Imported; selection: Selection } | undefined
      const ran = yield* self
        .import(plan, backend, progress, (result, selection) => {
          done = { result, selection }
        })
        .pipe(Effect.timeoutOption(Duration.millis(deadline)))
      const imported = Option.getOrElse(ran, () => done)
      return imported === undefined ? yield* new ImportTimedOutError() : imported
    })
  }

  /**
   * StartImport runs an import in the background, in the services of the caller. It fails with
   * ImportRunningError when the model is being imported already, ImportsBusyError past the cap.
   */
  start(plan: Plan, backend: string): Effect.Effect<string, ImportsBusyError | ImportRunningError> {
    const self = this
    return Effect.gen(function* () {
      const deadline = yield* self.importLimits(plan)
      let running = 0
      for (const j of self.byId.values()) {
        if (j.state !== "running") continue
        running++
        if (j.plan.id === plan.id) return yield* new ImportRunningError()
      }
      if (running >= MAX_ACTIVE_IMPORTS) return yield* new ImportsBusyError()
      const job: Running = {
        id: "imp_" + newId(),
        state: "running",
        progress: makeProgress({ phase: "" }),
        error: "",
        detail: "",
        errorCode: "",
        model: undefined,
        selection: undefined,
        started: Date.now(),
        plan,
        cancelled: false,
        work: undefined,
        done: undefined
      }
      self.byId.set(job.id, job)
      self.trim()
      const ctx = yield* Effect.context<never>()
      let finished: { readonly model: Model; readonly selection: Selection } | undefined
      const work = self.import(
        plan,
        backend,
        (p) => {
          // a note is said once, and stays on the page
          job.progress = p.note === "" ? { ...p, note: job.progress.note } : p
        },
        (res, selection) => {
          finished = { model: res.model, selection }
        }
      )
      const workFiber = Effect.runForkWith(ctx)(work)
      job.work = workFiber
      let timedOut = false
      const supervise = Effect.gen(function* () {
        yield* Effect.forkChild(
          Effect.sleep(Duration.millis(deadline)).pipe(
            Effect.andThen(
              Effect.sync(() => {
                timedOut = true
                workFiber.interruptUnsafe()
              })
            )
          )
        )
        const exit = yield* Fiber.await(workFiber)
        yield* self.settle(job, exit, finished, timedOut)
      })
      job.done = Effect.runForkWith(ctx)(supervise)
      return job.id
    })
  }

  private settle(
    job: Running,
    exit: Exit.Exit<unknown, unknown>,
    finished: { readonly model: Model; readonly selection: Selection } | undefined,
    timedOut: boolean
  ): Effect.Effect<void> {
    const l = this.l
    return Effect.gen(function* () {
      if (finished !== undefined) {
        job.state = "done"
        job.model = finished.model
        job.selection = finished.selection
        yield* Effect.logInfo(`Imported model ${finished.model.id}.`).pipe(
          Effect.annotateLogs({ event: "model.imported", model_id: finished.model.id })
        )
        return
      }
      if (job.cancelled) {
        const left = yield* Effect.exit(removeStaging(l.root.dir, job.plan))
        // A person chose this, so it isn't a failure.
        job.state = "cancelled"
        job.errorCode = CODE_CANCELLED
        job.detail = Exit.isSuccess(left)
          ? "The import was cancelled, and what it downloaded was removed."
          : // pruneStaging clears it once nothing has touched it for a while.
            "The import was cancelled, but what it downloaded could not be removed yet. LocalBase will clear it later."
        yield* Effect.logInfo("Model import cancelled.").pipe(Effect.annotateLogs({ event: "model.import-cancelled" }))
        if (Exit.isFailure(left)) {
          const reason = left.cause.reasons.find(Cause.isFailReason)
          yield* Effect.logWarning("A cancelled import's download could not be removed.").pipe(
            Effect.annotateLogs({
              event: "model.import-cleanup-failed",
              error: boundedText(reason !== undefined ? errorText(reason.error) : "", 1024)
            })
          )
        }
        return
      }
      job.state = "failed"
      if (timedOut) {
        job.error = TIMED_OUT
        job.errorCode = CODE_TIMED_OUT
      } else {
        const reasons = Exit.isFailure(exit) ? exit.cause.reasons : []
        const failure = reasons.find(Cause.isFailReason)
        const defect = reasons.find(Cause.isDieReason)
        // A defect is still the import's failure, said as it is; only an interruption alone is a
        // shutdown.
        const text =
          failure !== undefined
            ? errorText(failure.error)
            : defect !== undefined
              ? errorText(defect.defect)
              : "context canceled"
        job.error = boundedText(text, 1024)
        if (failure !== undefined && failure.error instanceof RefusedError) job.errorCode = failure.error.code
      }
      yield* Effect.logWarning("Model import failed.").pipe(
        Effect.annotateLogs({ event: "model.import-failed", error: job.error })
      )
    })
  }

  /**
   * CancelImport stops a running import and discards what it downloaded. It reports whether the job
   * exists; a finished job stays as it ended.
   */
  cancel(id: string): boolean {
    const job = this.byId.get(id)
    if (job === undefined) return false
    if (job.state === "running") {
      job.cancelled = true
      job.work?.interruptUnsafe()
    }
    return true
  }

  /** StopImports ends running imports for a shutdown, within grace. What they downloaded stays, to resume after a restart. */
  stop(graceMs: number): Effect.Effect<void> {
    const pending: Array<Fiber.Fiber<void, never>> = []
    for (const job of this.byId.values()) {
      if (job.state === "running") job.work?.interruptUnsafe()
      if (job.done !== undefined) pending.push(job.done)
    }
    return Fiber.awaitAll(pending).pipe(Effect.timeoutOption(Duration.millis(graceMs)), Effect.asVoid)
  }

  /** A snapshot of a job, or undefined. */
  job(id: string): Job | undefined {
    const j = this.byId.get(id)
    if (j === undefined) return undefined
    return {
      id: j.id,
      state: j.state,
      progress: j.progress,
      error: j.error,
      detail: j.detail,
      errorCode: j.errorCode,
      model: j.model,
      selection: j.selection,
      started: j.started,
      plan: j.plan
    }
  }
}
