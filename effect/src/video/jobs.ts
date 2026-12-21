// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Local video generation jobs (internal/video/jobs.go, TS video-job-manager.ts): one job at a time
 * on the stable-diffusion.cpp video runtime, its private artifact files, and their bounded
 * retention.
 *
 * Go guards the jobs with a mutex and runs each job on a goroutine with a cancellable context. Here
 * each job runs on its own fiber; every state change happens in one synchronous step, so the
 * checks Go makes under the lock hold here between yields. The context is a Deferred: cancelling
 * it interrupts whatever the job is waiting on (admission, the backend, the converter, the poll
 * sleep).
 */
import { Cause, Deferred, Effect, Exit, Fiber } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { admissionError } from "../memory/admission.ts"
import {
  ArtifactLimitError,
  BackendFailedError,
  fromUnknown,
  VideoBusyError,
  type VideoError,
  videoError
} from "./errors.ts"

export const DEFAULT_MAX_ARTIFACT_BYTES = 64 << 20
export const DEFAULT_MAX_ARTIFACT_BYTES_TOTAL = 256 << 20
export const DEFAULT_MAX_TERMINAL_JOBS = 20
export const DEFAULT_TERMINAL_TTL_MS = 15 * 60_000
export const DEFAULT_POLL_INTERVAL_MS = 1_000

/** A job's lifecycle state. */
export type State = "queued" | "in_progress" | "completed" | "failed" | "cancelled"

/** A completed job's retained file. */
export interface Artifact {
  readonly bytes: number
  readonly mimeType: string
  /** mp4 | avi | webm | webp */
  readonly format: string
  readonly fps: number
  readonly frames: number
}

/** A snapshot of a job. */
export interface Job {
  readonly id: string
  readonly state: State
  /** epoch milliseconds */
  readonly createdAt: number
  /** epoch milliseconds; undefined until the job is terminal (Go's zero time) */
  readonly terminalAt: number | undefined
  /** completed */
  readonly artifact: Artifact | undefined
  /** failed */
  readonly failure: Error | undefined
  /** cancelled: backend | cancelled | deadline | shutdown */
  readonly reason: string
}

/** A generated video from the backend, or prepared for retention. */
export interface Media {
  readonly data: Uint8Array
  readonly mimeType: string
  readonly format: string
  readonly fps: number
  readonly frames: number
}

/** The backend's view of a job: queued, generating, completed (with media), failed or cancelled. */
export interface BackendJob {
  readonly id: string
  readonly status: string
  readonly media?: Media | undefined
}

/** The stable-diffusion.cpp video API. */
export interface Backend {
  submit(input: Readonly<Record<string, unknown>>): Effect.Effect<BackendJob, Error>
  get(id: string): Effect.Effect<BackendJob, Error>
}

/** Holds the video runtime for a job until it is released. */
export interface Admission {
  /** Waits for the runtime to start. */
  readonly ready: Effect.Effect<void, Error>
  release(): void
}

/**
 * Admits the video runtime for a job; undefined means it is unavailable. When the job is cancelled
 * while it waits, it is interrupted (where Go's acquire sees its ctx end) and the manager waits for
 * it to end. An Admission it returned before the interrupt took effect is kept and released, as Go
 * keeps whatever acquire returned. Effect drops the value of an effect whose interrupt lands as it
 * completes, so acquire must be interrupt-safe: interrupted, it leaves nothing admitted (the
 * runtime's ServiceManager.acquire releases a lease handed to an interrupted waiter).
 */
export type Acquire = Effect.Effect<Admission | undefined, Error>

/** Options of a Manager. Missing or non-positive limits take the TS defaults. */
export interface Options {
  readonly backend: Backend
  /** Holds video-jobs/<id>/ (removed when the manager starts). */
  readonly tempDir: string
  /** Converts a backend artifact before retention (the AVI to MP4 converter); undefined keeps it as generated. */
  readonly prepare?: ((media: Media, dir: string, maxBytes: number) => Effect.Effect<Media, Error>) | undefined
  /**
   * Reports a job that could not be stopped cleanly. It runs on the job's fibers, which carry the
   * services of the start call (logger, tracer, log annotations).
   */
  readonly onContainmentFailure?: ((jobId: string, source: string, err: Error) => Effect.Effect<void>) | undefined
  readonly maxArtifactBytes?: number | undefined
  readonly maxArtifactBytesTotal?: number | undefined
  readonly maxTerminalJobs?: number | undefined
  readonly terminalTtlMs?: number | undefined
  readonly pollIntervalMs?: number | undefined
  /** epoch milliseconds */
  readonly now?: (() => number) | undefined
}

/** What start answers: the job's first snapshot and its terminal snapshot to come. */
export interface Started {
  readonly job: Job
  readonly terminal: Effect.Effect<Job>
}

/** What cancel answers: the job's snapshot and, if its runtime could not be stopped, why. */
export interface Cancelled {
  readonly job: Job
  readonly error: Error | undefined
}

/** The job's context ended: what bound effects fail with. */
class JobCancelled extends Error {}
const CANCELLED = new JobCancelled("context canceled")

/** One attempt to terminate a job. Another caller waits on done and then reads err. */
interface Termination {
  readonly done: Deferred.Deferred<void>
  err: Error | undefined
}

class JobEntry {
  // the context
  private readonly ctx = Deferred.makeUnsafe<void>()
  ctxDone = false

  state: State = "queued"
  terminalAt: number | undefined = undefined
  artifact: Artifact | undefined = undefined
  /** artifact bytes being written */
  pending = 0
  failure: Error | undefined = undefined
  reason = ""
  backendId = ""
  admission: Admission | undefined = undefined
  /** the termination under way */
  terminating: Termination | undefined = undefined
  /** an artifact being persisted */
  completing: Deferred.Deferred<void> | undefined = undefined

  /** done once admission settled */
  readonly admitted = Deferred.makeUnsafe<void>()
  readonly terminal = Deferred.makeUnsafe<Job>()
  deadline: Fiber.Fiber<void> | undefined = undefined
  /** the deadline fired: its own fiber is terminating the job */
  expiring = false

  constructor(
    readonly id: string,
    readonly owner: string,
    readonly created: number,
    readonly dir: string,
    /** stops the runtime under the job (supervised stop) */
    readonly stop: Effect.Effect<void, Error>
  ) {}

  cancel(): void {
    if (this.ctxDone) return
    this.ctxDone = true
    Deferred.doneUnsafe(this.ctx, Exit.void)
  }

  /** Ends with the context. */
  get done(): Effect.Effect<void> {
    return Deferred.await(this.ctx)
  }

  /** Runs effect until it ends or the context does; then it fails with CANCELLED. */
  bound<A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E | JobCancelled> {
    return Effect.raceFirst(effect, Deferred.await(this.ctx).pipe(Effect.andThen(Effect.fail(CANCELLED))))
  }

  /** Finished or being stopped. */
  get stopped(): boolean {
    return this.terminalAt !== undefined || this.terminating !== undefined
  }
}

const asError = (cause: Cause.Cause<unknown>): Error => {
  const e = Cause.squash(cause)
  return e instanceof Error ? e : fromUnknown(e)
}

const removeAll = (path: string) => {
  try {
    fs.rmSync(path, { recursive: true, force: true })
  } catch {
    // os.RemoveAll's error is ignored too
  }
}

/** Owns the jobs. */
export class Manager {
  private readonly root: string
  private readonly jobs = new Map<string, JobEntry>()
  private active: JobEntry | undefined = undefined
  private stopping = false
  private readonly maxArtifactBytes: number
  private readonly maxArtifactBytesTotal: number
  private readonly maxTerminalJobs: number
  private readonly terminalTtlMs: number
  private readonly pollIntervalMs: number
  private readonly now: () => number

  private constructor(private readonly o: Options) {
    const positive = (v: number | undefined, d: number) => (v !== undefined && v > 0 ? v : d)
    this.maxArtifactBytes = positive(o.maxArtifactBytes, DEFAULT_MAX_ARTIFACT_BYTES)
    this.maxArtifactBytesTotal = positive(o.maxArtifactBytesTotal, DEFAULT_MAX_ARTIFACT_BYTES_TOTAL)
    this.maxTerminalJobs = positive(o.maxTerminalJobs, DEFAULT_MAX_TERMINAL_JOBS)
    this.terminalTtlMs = positive(o.terminalTtlMs, DEFAULT_TERMINAL_TTL_MS)
    this.pollIntervalMs = positive(o.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS)
    this.now = o.now ?? Date.now
    this.root = join(o.tempDir, "video-jobs")
  }

  /** Removes leftovers from an earlier run and returns a manager (NewManager). */
  static make(o: Options): Effect.Effect<Manager, VideoError> {
    return Effect.try({
      try: () => {
        const m = new Manager(o)
        fs.rmSync(m.root, { recursive: true, force: true })
        return m
      },
      catch: fromUnknown
    })
  }

  /**
   * Accepts a job and runs it. terminal waits for the job's terminal snapshot. Fails with
   * VideoBusyError when a job is active or the manager is stopping. The runner and the deadline
   * are detached fibers that keep the caller's services (logger, tracer, annotations).
   */
  start(
    owner: string,
    input: Readonly<Record<string, unknown>>,
    deadlineMs: number,
    acquire: Acquire,
    stop: Effect.Effect<void, Error>
  ): Effect.Effect<Started, VideoBusyError | VideoError> {
    return Effect.suspend((): Effect.Effect<Started, VideoBusyError | VideoError> => {
      this.prune()
      if (this.stopping || this.active !== undefined) return Effect.fail(new VideoBusyError())
      let j: JobEntry
      try {
        j = this.create(owner, stop)
      } catch (e) {
        return Effect.fail(fromUnknown(e))
      }
      this.active = j
      this.jobs.set(j.id, j)
      const job = this.snapshot(j)
      const deadline = Effect.sleep(Math.max(0, deadlineMs)).pipe(
        Effect.andThen(Effect.sync(() => (j.expiring = true))),
        Effect.andThen(this.expire(j))
      )
      const run = this.run(j, input, acquire)
      return Effect.gen(function* () {
        // detached, as Go's goroutine and timer outlive the request, but with the caller's services
        j.deadline = yield* Effect.forkDetach(deadline)
        yield* Effect.forkDetach(run)
        return { job, terminal: Deferred.await(j.terminal) }
      }).pipe(Effect.uninterruptible)
    })
  }

  /** The owner's job. */
  get(owner: string, id: string): Effect.Effect<Job | undefined> {
    return Effect.sync(() => {
      this.prune()
      const j = this.jobs.get(id)
      return j === undefined || j.owner !== owner ? undefined : this.snapshot(j)
    })
  }

  /** The path and metadata of the owner's completed job. */
  artifact(
    owner: string,
    id: string
  ): Effect.Effect<{ readonly path: string; readonly artifact: Artifact } | undefined> {
    return Effect.sync(() => {
      this.prune()
      const j = this.jobs.get(id)
      if (j === undefined || j.owner !== owner || j.artifact === undefined) return undefined
      return { path: join(j.dir, "artifact"), artifact: j.artifact }
    })
  }

  /** Stops the owner's job and returns its snapshot, with the error of a stop that failed. */
  cancel(owner: string, id: string): Effect.Effect<Cancelled | undefined> {
    return Effect.suspend(() => {
      this.prune()
      const j = this.jobs.get(id)
      if (j === undefined || j.owner !== owner) return Effect.succeed(undefined)
      return this.terminate(j, "cancelled", undefined).pipe(
        Effect.match({ onFailure: (e) => e, onSuccess: () => undefined }),
        Effect.map((error) => ({ job: this.snapshot(j), error }))
      )
    })
  }

  /** Removes the owner's finished job and its files. */
  delete(owner: string, id: string): Effect.Effect<boolean> {
    return Effect.sync(() => {
      this.prune()
      const j = this.jobs.get(id)
      if (j === undefined || j.owner !== owner || j.terminalAt === undefined) return false
      this.remove(j)
      return true
    })
  }

  /** How many jobs are generating: at most one. */
  get activeJobs(): number {
    return this.active !== undefined ? 1 : 0
  }

  /** Refuses new jobs and stops the active one. */
  shutdown(): Effect.Effect<void, Error> {
    return Effect.suspend(() => {
      this.prune()
      this.stopping = true
      const a = this.active
      return a === undefined ? Effect.void : this.terminate(a, "shutdown", undefined)
    })
  }

  /** Stops the active job (its runtime is being replaced). */
  cancelActive(): Effect.Effect<void, Error> {
    return Effect.suspend(() => {
      this.prune()
      const a = this.active
      return a === undefined ? Effect.void : this.terminate(a, "cancelled", undefined)
    })
  }

  /** Fails the active job with a memory-pressure refusal (TS failActiveForMemoryPressure). */
  failActiveForMemoryPressure(): Effect.Effect<void, Error> {
    return Effect.suspend(() => {
      this.prune()
      const a = this.active
      if (a === undefined) return Effect.void
      return this.terminate(a, "", admissionError({ reason: "memory-pressure", poolId: "system" }))
    })
  }

  // ---- lifecycle ----------------------------------------------------------------------------

  private create(owner: string, stop: Effect.Effect<void, Error>): JobEntry {
    const id = crypto.randomUUID()
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 })
    try {
      fs.chmodSync(this.root, 0o700)
    } catch {
      // os.Chmod's error is ignored too
    }
    const dir = join(this.root, id)
    fs.mkdirSync(dir, { mode: 0o700 })
    return new JobEntry(id, owner, this.now(), dir, stop)
  }

  /** Admits the runtime, submits the job and polls it to the end. */
  private run(j: JobEntry, input: Readonly<Record<string, unknown>>, acquire: Acquire): Effect.Effect<void> {
    const self = this
    const body = Effect.gen(function* () {
      const admitted = yield* self.admit(j, acquire)
      if (Exit.isSuccess(admitted)) j.admission = admitted.value
      Deferred.doneUnsafe(j.admitted, Exit.void)
      const adm = yield* admitted
      if (j.stopped) return
      if (adm === undefined) return yield* videoError("Video runtime admission is unavailable.")
      yield* j.bound(adm.ready)
      if (j.stopped) return
      const sub = yield* j.bound(self.o.backend.submit(input))
      if (j.stopped || j.ctxDone) return
      j.backendId = sub.id
      j.state = sub.status === "generating" ? "in_progress" : "queued"
      while (!j.stopped) {
        const update = yield* j.bound(self.o.backend.get(sub.id))
        yield* self.apply(j, update)
        if (j.stopped) return
        yield* j.bound(Effect.sleep(self.pollIntervalMs))
      }
    })
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(body)
      if (Exit.isSuccess(exit) || j.ctxDone) return
      if (j.terminating !== undefined) return
      const err = asError(exit.cause)
      const terminated = yield* Effect.exit(self.terminate(j, "", err))
      if (Exit.isFailure(terminated)) yield* self.report(j, "runner", asError(terminated.cause))
    })
  }

  /**
   * Runs acquire until it ends or the context does. Cancelled, it is interrupted and waited for; an
   * Admission it had already returned is kept (Go keeps whatever acquire(ctx) returned), so finish
   * releases it. raceFirst would drop it.
   */
  private admit(j: JobEntry, acquire: Acquire): Effect.Effect<Exit.Exit<Admission | undefined, Error>> {
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(acquire)
      yield* Effect.raceFirst(Fiber.await(fiber), j.done)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      return Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? Exit.fail(CANCELLED) : exit
    })
  }

  private apply(j: JobEntry, update: BackendJob): Effect.Effect<void, Error> {
    const self = this
    return Effect.gen(function* () {
      if (j.stopped || j.ctxDone) return
      if (update.id !== j.backendId) return yield* videoError("Video backend returned a mismatched job ID.")
      switch (update.status) {
        case "queued":
        case "generating":
          j.state = update.status === "generating" ? "in_progress" : "queued"
          return
        case "completed": {
          j.state = "in_progress"
          const done = Deferred.makeUnsafe<void>()
          j.completing = done
          const persisted = yield* Effect.exit(self.persist(j, update.media))
          j.completing = undefined
          Deferred.doneUnsafe(done, Exit.void)
          const a = yield* persisted
          if (!j.stopped) {
            j.artifact = a
            j.state = "completed"
            self.finish(j)
          }
          return
        }
        case "failed":
          j.failure = new BackendFailedError()
          j.state = "failed"
          self.finish(j)
          return
        default:
          j.reason = "backend"
          j.state = "cancelled"
          self.finish(j)
      }
    })
  }

  private expire(j: JobEntry): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (j.stopped) return Effect.void
      return this.terminate(j, "deadline", undefined).pipe(Effect.catch((err) => this.report(j, "deadline", err)))
    })
  }

  /**
   * Stops a job: cancelled with reason, or failed with failure. The runtime is stopped (supervised
   * stop) before files are removed; a stop that fails leaves the job running so it can be retried,
   * and every caller waiting on that attempt hears it failed.
   */
  private terminate(j: JobEntry, reason: string, failure: Error | undefined): Effect.Effect<void, Error> {
    const self = this
    return Effect.suspend(() => {
      if (j.terminalAt !== undefined) return Effect.void
      const current = j.terminating
      if (current !== undefined) {
        return Deferred.await(current.done).pipe(
          Effect.andThen(Effect.suspend(() => (current.err !== undefined ? Effect.fail(current.err) : Effect.void)))
        )
      }
      const t: Termination = { done: Deferred.makeUnsafe<void>(), err: undefined }
      j.terminating = t
      return Effect.gen(function* () {
        j.cancel()
        yield* Deferred.await(j.admitted)
        const completing = j.completing
        const stopped = yield* Effect.exit(j.stop)
        if (Exit.isFailure(stopped)) {
          const err = asError(stopped.cause)
          j.terminating = undefined
          t.err = err
          return yield* Effect.fail(err)
        }
        if (completing !== undefined) yield* Deferred.await(completing)
        if (j.terminalAt !== undefined) return
        try {
          fs.rmSync(join(j.dir, "artifact"))
        } catch (e) {
          if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) {
            j.failure = fromUnknown(e)
            j.state = "failed"
            self.finish(j)
            return
          }
        }
        j.pending = 0
        if (failure !== undefined) {
          j.failure = failure
          j.state = "failed"
        } else {
          j.reason = reason
          j.state = "cancelled"
        }
        self.finish(j)
      }).pipe(Effect.ensuring(Effect.sync(() => Deferred.doneUnsafe(t.done, Exit.void))), Effect.uninterruptible)
    })
  }

  private report(j: JobEntry, source: string, err: Error): Effect.Effect<void> {
    return this.o.onContainmentFailure !== undefined ? this.o.onContainmentFailure(j.id, source, err) : Effect.void
  }

  /** Writes the (prepared) artifact privately, within the limits. */
  private persist(j: JobEntry, media: Media | undefined): Effect.Effect<Artifact, Error> {
    const self = this
    return Effect.gen(function* () {
      if (media === undefined) return yield* videoError("Video backend returned no media.")
      if (media.data.length > self.maxArtifactBytes) return yield* new ArtifactLimitError({ where: "per job" })
      let prepared = media
      if (self.o.prepare !== undefined) prepared = yield* j.bound(self.o.prepare(media, j.dir, self.maxArtifactBytes))
      if (j.ctxDone) return yield* Effect.fail(CANCELLED)
      const size = prepared.data.length
      if (size > self.maxArtifactBytes) return yield* new ArtifactLimitError({ where: "prepared, per job" })
      const room = self.makeRoom(size)
      if (room !== undefined) return yield* room
      j.pending = size
      const path = join(j.dir, "artifact")
      yield* Effect.tryPromise({
        try: (signal) => fs.promises.writeFile(path, prepared.data, { mode: 0o600, signal }),
        catch: fromUnknown
      })
      yield* Effect.sync(() => {
        try {
          fs.chmodSync(path, 0o600)
        } catch {
          // os.Chmod's error is ignored too
        }
      })
      return {
        bytes: size,
        mimeType: prepared.mimeType,
        format: prepared.format,
        fps: prepared.fps,
        frames: prepared.frames
      } satisfies Artifact
    })
  }

  /** Evicts the oldest finished jobs for a new artifact; the limit error if there is no room. */
  private makeRoom(size: number): ArtifactLimitError | undefined {
    if (size > this.maxArtifactBytesTotal) return new ArtifactLimitError({ where: "aggregate" })
    this.prune()
    for (;;) {
      const terminal = this.terminalJobs()
      if (terminal.length < this.maxTerminalJobs && this.artifactBytes() + size <= this.maxArtifactBytesTotal) {
        return undefined
      }
      const oldest = terminal[0]
      if (oldest === undefined) return new ArtifactLimitError({ where: "aggregate" })
      this.remove(oldest)
    }
  }

  /** Records the terminal time and hands the job back. */
  private finish(j: JobEntry): void {
    if (j.terminalAt !== undefined) return
    j.terminalAt = this.now()
    if (j.deadline !== undefined && !j.expiring) j.deadline.interruptUnsafe()
    j.admission?.release()
    if (this.active === j) this.active = undefined
    Deferred.doneUnsafe(j.terminal, Exit.succeed(this.snapshot(j)))
    this.prune()
  }

  private snapshot(j: JobEntry): Job {
    return {
      id: j.id,
      state: j.state,
      createdAt: j.created,
      terminalAt: j.terminalAt,
      artifact: j.artifact,
      failure: j.failure,
      reason: j.reason
    }
  }

  /** Drops finished jobs past the TTL or beyond the count. */
  private prune(): void {
    const now = this.now()
    for (const j of this.terminalJobs()) {
      if (now - (j.terminalAt ?? now) >= this.terminalTtlMs) this.remove(j)
    }
    for (let terminal = this.terminalJobs(); terminal.length > this.maxTerminalJobs; terminal = this.terminalJobs()) {
      const oldest = terminal[0]
      if (oldest !== undefined) this.remove(oldest)
    }
  }

  private terminalJobs(): Array<JobEntry> {
    const out: Array<JobEntry> = []
    for (const j of this.jobs.values()) if (j.terminalAt !== undefined) out.push(j)
    // stable, as the insertion order breaks ties between equal times
    return out.sort((a, b) => (a.terminalAt ?? 0) - (b.terminalAt ?? 0))
  }

  private artifactBytes(): number {
    let n = 0
    for (const j of this.terminalJobs()) n += j.artifact !== undefined ? j.artifact.bytes : j.pending
    return n
  }

  private remove(j: JobEntry): void {
    removeAll(j.dir)
    this.jobs.delete(j.id)
  }
}
