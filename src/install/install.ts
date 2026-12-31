// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Installs a catalog model: downloads each artifact, checks it against the catalog, renames it into place. */
import { Cause, Context, Duration, Effect, Semaphore } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { type Client, makeClient, newClient } from "../acquire/client.ts"
import { download, IntegrityError, removeQuietly, sha256File, sizeOf, type Writer } from "../acquire/download.ts"
import { Budget, FREE_SPACE_RESERVE, freeBytes } from "../acquire/limits.ts"
import { origin, redactorFor } from "../acquire/profiles.ts"
import { bytesToCome, downloadUrl } from "../catalog/download.ts"
import { type Artifact, primary, type SpecFields } from "../catalog/spec.ts"
import { bytesText } from "../memory/gib.ts"
import { hfEndpoint, hfToken as resolveHfToken } from "../hub/settings.ts"
import { checkOwnedRegular, FileSystemError, UnsafeFileError } from "../safefile/safefile.ts"
import { errorText } from "../shared/errors.ts"
import { printable, printableASCII, quoted } from "../termsafe/termsafe.ts"
import { type Hash, readsDiffered, recordPublished, verifyWith } from "./checksums.ts"
import { CheckError, DiskSpaceError, InstallError, InterruptedError, LockTimeoutError, MessageError } from "./reason.ts"

export { freeBytes, sha256File, type Writer }
export { type Hash, isVerified, verify, verifyWith, withCacheLock } from "./checksums.ts"

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/** Install progress. Fields a kind doesn't use hold "" or 0. */
export interface Event {
  /** started | download-progress | verification-started | verification-completed | note | completed | failed */
  readonly kind: string
  readonly modelId: string
  readonly artifactCount: number
  readonly filename: string
  readonly index: number
  readonly downloaded: number
  readonly total: number
  readonly percent: number
  /** cached-identity | sha256 | second-read */
  readonly verification: string
  /** preparing | downloading | verifying | publishing (failed) */
  readonly phase: string
  /** A sentence the person must see (note). It names no path. */
  readonly note: string
  readonly err: unknown
}

const event = (fields: Partial<Event> & Pick<Event, "kind" | "modelId">): Event => ({
  artifactCount: 0,
  filename: "",
  index: 0,
  downloaded: 0,
  total: 0,
  percent: 0,
  verification: "",
  phase: "",
  note: "",
  err: undefined,
  ...fields
})

export interface Options {
  readonly weightBudget?: number | undefined
  /** The saved Hugging Face token; HF_TOKEN when empty. */
  readonly hfToken?: string
  readonly report?: (e: Event) => void
  /** Sends each request instead of the guarded network client. */
  readonly fetch?: Fetch
  /** Lets a catalog entry's source be at a private address. */
  readonly allowPrivate?: boolean
  /** The free-disk probe. A failure skips the check. */
  readonly available?: (dir: string) => Effect.Effect<number, unknown>
  /** Wraps the write a download makes (tests: a full disk). */
  readonly wrapWriter?: (write: Writer) => Writer
  /** Runs between the rename and the new record (tests). */
  readonly beforeRecord?: () => void
  readonly hash?: Hash
  /**
   * A deadline that includes waiting for the model's lock. Passing it fails with a TimeoutError, and
   * the failed event carries one too; an Effect.timeout around the install reads as an interruption.
   */
  readonly timeoutMs?: number
}

const DEADLINE = "the install passed its deadline"

/** Runs a synchronous file system call, failing with its errno. */
const sys = <A>(path: string, f: () => A): Effect.Effect<A, FileSystemError> =>
  Effect.try({ try: f, catch: (e) => FileSystemError.from(path, e) })

/**
 * One lock per model directory for the whole process: an install from the admin API can overlap the
 * one a launch starts for the same model.
 */
const ModelLocks = Context.Reference<Map<string, Semaphore.Semaphore>>("install/ModelLocks", {
  defaultValue: () => new Map()
})

/** Runs effect holding the in-process lock for key. Waiting for it is interruptible. */
export const withModelLock = <A, E, R>(key: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(Effect.service(ModelLocks), (locks) => {
    const sem = locks.get(key) ?? Semaphore.makeUnsafe(1)
    locks.set(key, sem)
    return sem.withPermits(1)(effect)
  })

interface Run {
  readonly spec: SpecFields
  readonly dir: string
  readonly options: Options
  readonly client: Client
  readonly token: string
  readonly report: (e: Event) => void
  /** preparing | downloading | verifying | publishing */
  phase: string
  /** What is left of the weight budget. */
  remaining: number | undefined
}

/** Installs every artifact of s into dir and returns the primary path. */
export const model = Effect.fn("install.model")(function* (s: SpecFields, dir: string, o: Options = {}) {
  yield* Effect.annotateCurrentSpan({ "localbase.model.id": s.modelId })
  let deadlinePassed = false
  const install = withModelLock(
    join(dir, s.modelId),
    installModel(s, dir, o, () => deadlinePassed)
  )
  if (o.timeoutMs === undefined) return yield* install
  // Marked before the race interrupts the install, so its failed event can tell the two apart.
  const timer = Effect.sleep(Duration.millis(o.timeoutMs)).pipe(
    Effect.andThen(
      Effect.suspend(() => {
        deadlinePassed = true
        return Effect.fail(new Cause.TimeoutError(DEADLINE))
      })
    )
  )
  return yield* Effect.raceFirst(install, timer)
})

const clientFor = Effect.fnUntraced(function* (o: Options, token: string) {
  const endpoint = yield* hfEndpoint
  const send = o.fetch
  if (send === undefined) return yield* newClient(undefined, token, [], o.allowPrivate === true, endpoint)
  return makeClient({
    profile: undefined,
    hfToken: token,
    hfOrigins: [origin(endpoint) ?? ""],
    hop: (url, method, headers, signal) =>
      send(url, { method, headers, redirect: "manual", ...(signal !== undefined ? { signal } : {}) })
  })
})

const checkDiskSpace = Effect.fnUntraced(function* (s: SpecFields, dir: string, o: Options) {
  const free = yield* Effect.result((o.available ?? freeBytes)(dir))
  if (free._tag === "Failure") return
  const need = bytesToCome(s, dir)
  const usable = free.success - FREE_SPACE_RESERVE
  if (need === 0 || need <= usable) return
  return yield* new DiskSpaceError({
    message: `Insufficient disk space to install ${quoted(s.modelId)}: requires ${bytesText(need)}, ${bytesText(Math.max(usable, 0))} can be used at ${dir}.`
  })
})

const installModel = (s: SpecFields, dir: string, o: Options, deadlinePassed: () => boolean) => {
  const report = o.report ?? (() => {})
  let run: Run | undefined
  const failed = (err: unknown) =>
    Effect.sync(() => report(event({ kind: "failed", modelId: s.modelId, phase: run?.phase ?? "preparing", err })))
  return Effect.gen(function* () {
    if (s.artifacts.some((a) => a.expectedSizeBytes <= 0 || a.sha256 === "")) {
      return yield* new InstallError({
        message: `Managed model ${s.modelId} is missing authoritative size and SHA-256 metadata; installation is disabled until the catalog is repaired.`
      })
    }
    yield* sys(dir, () => fs.mkdirSync(dir, { recursive: true, mode: 0o700 }))
    yield* checkDiskSpace(s, dir, o)
    report(event({ kind: "started", modelId: s.modelId, artifactCount: s.artifacts.length }))
    const token = yield* resolveHfToken(o.hfToken)
    const client = yield* clientFor(o, token)
    run = { spec: s, dir, options: o, client, token, report, phase: "preparing", remaining: o.weightBudget }
    for (const [i, a] of s.artifacts.entries()) yield* installArtifact(run, a, i + 1)
    report(event({ kind: "completed", modelId: s.modelId }))
    return join(dir, primary(s)?.filename ?? "")
  }).pipe(
    Effect.tapError(failed),
    Effect.onInterrupt(() => failed(deadlinePassed() ? new Cause.TimeoutError(DEADLINE) : new InterruptedError()))
  )
}

const eventFields = (run: Run, a: Artifact, index: number) => ({
  modelId: run.spec.modelId,
  filename: a.filename,
  index,
  artifactCount: run.spec.artifacts.length
})

const FULL_DISK = ["ENOSPC", "EDQUOT"]
const UNOPENED =
  'Check that you may write to the folder the model is in. "local-base logs --level error" has the full error.'

/** Why a check that didn't finish failed, and what to do. */
const checkError = (a: Artifact, path: string, cause: FileSystemError | LockTimeoutError | InstallError) => {
  const say = (why: string, next: string) => CheckError.of(a.filename, why, next, cause)
  if (cause instanceof LockTimeoutError) {
    return say("another LocalBase process is using the record of checked files", "Let it finish first.")
  }
  if (cause instanceof FileSystemError && cause.path === path) {
    return say(`reading it failed (${cause.code})`, "If this happens again, check the disk.")
  }
  const code = cause instanceof FileSystemError ? cause.code : ""
  const why = "the record of checked files can't be opened or written" + (code && ` (${code})`)
  return say(why, FULL_DISK.includes(code) ? "The disk is full, so free up some space." : UNOPENED)
}

/** How to repeat a check that didn't finish. A full-size file counts as installed, so no page offers it. */
const retry = (run: Run, path: string) =>
  path.endsWith(".partial")
    ? "To try again, install the model again."
    : `To try again, run "local-base models install ${run.spec.modelId}".`

/** Fails with an IntegrityError for a damaged file, and anything else for one that couldn't be checked. */
const verifyArtifact = Effect.fnUntraced(function* (run: Run, a: Artifact, index: number, path: string) {
  run.phase = "verifying"
  const fields = eventFields(run, a, index)
  run.report(event({ ...fields, kind: "verification-started" }))
  const verification = yield* verifyWith(path, a, run.dir, run.options.hash).pipe(
    Effect.mapError((e) => {
      if (e instanceof IntegrityError || e instanceof UnsafeFileError) return e
      const { message, cause } = e instanceof CheckError ? e : checkError(a, path, e)
      return new CheckError({ message: `${message} ${retry(run, path)}`, cause })
    }),
    Effect.tapError((e) => {
      const [log, error] =
        e instanceof IntegrityError
          ? [Effect.logWarning("A model file failed its check."), e.message]
          : [Effect.logError("A model file could not be checked."), errorText(e instanceof CheckError ? e.cause : e)]
      return log.pipe(Effect.annotateLogs({ event: "models.check-failed", model_id: run.spec.modelId, error }))
    })
  )
  if (verification === "second-read") run.report(event({ ...fields, kind: "note", note: readsDiffered(a) }))
  run.report(event({ ...fields, kind: "verification-completed", verification }))
})

const publish = Effect.fnUntraced(function* (run: Run, a: Artifact, partial: string, out: string) {
  run.phase = "publishing"
  yield* sys(partial, () => fs.renameSync(partial, out))
  run.options.beforeRecord?.()
  yield* recordPublished(out, a, run.dir)
})

/** What is wrong with the file at path; undefined when it is the artifact. One that can't be checked fails. */
const damageOf = (run: Run, a: Artifact, index: number, path: string) =>
  verifyArtifact(run, a, index, path).pipe(
    Effect.as(undefined),
    Effect.catchTag("IntegrityError", (e) => Effect.succeed(e))
  )

/** Deletes a damaged file and says that the download starts again. One the weight budget can't replace stays. */
const discard = Effect.fnUntraced(function* (
  run: Run,
  a: Artifact,
  index: number,
  path: string,
  damage: IntegrityError
) {
  if (run.remaining !== undefined && a.expectedSizeBytes > run.remaining) {
    return yield* new InstallError({
      message: `Existing model failed verification: ${damage.why}. Replacement exceeds the weight budget.`
    })
  }
  run.phase = "preparing"
  removeQuietly(path)
  const note = `${printable(a.filename)} was damaged or an older version and had to be downloaded again: ${damage.why}.`
  run.report(event({ ...eventFields(run, a, index), kind: "note", note }))
})

/**
 * Deals with a file already at out. True when it verifies; otherwise it is gone, a short one having
 * become the partial to resume.
 */
const keepExisting = Effect.fnUntraced(function* (run: Run, a: Artifact, index: number, out: string) {
  const partial = out + ".partial"
  const existing = sizeOf(out)
  if (existing === undefined) return false
  if (existing < a.expectedSizeBytes) {
    const p = sizeOf(partial)
    if (p === undefined || p > a.expectedSizeBytes || existing > p) {
      removeQuietly(partial)
      yield* sys(out, () => fs.renameSync(out, partial))
    } else removeQuietly(out)
    return false
  }
  const damage = yield* damageOf(run, a, index, out)
  if (damage === undefined) return true
  yield* discard(run, a, index, out, damage)
  removeQuietly(partial)
  return false
})

const installArtifact = Effect.fnUntraced(function* (run: Run, a: Artifact, index: number) {
  const out = join(run.dir, a.filename)
  const partial = out + ".partial"
  run.phase = "preparing"
  if (yield* keepExisting(run, a, index, out)) return
  // Before anything reads its size or hashes it: a link here could otherwise be verified by what it
  // points at and then published as the model.
  yield* checkOwnedRegular(partial)
  const p = sizeOf(partial)
  if (p !== undefined && p >= a.expectedSizeBytes) {
    const damage = yield* damageOf(run, a, index, partial)
    if (damage === undefined) return yield* publish(run, a, partial, out)
    yield* discard(run, a, index, partial, damage)
  }
  if (run.remaining !== undefined) {
    if (a.expectedSizeBytes > run.remaining) {
      return yield* new InstallError({
        message: "Additional model files exceed the weight budget. Review the plan and file integrity."
      })
    }
    run.remaining -= a.expectedSizeBytes
  }
  yield* downloadArtifact(run, a, index, partial)
  yield* verifyArtifact(run, a, index, partial).pipe(
    Effect.tapErrorTag("IntegrityError", () => Effect.sync(() => removeQuietly(partial)))
  )
  yield* publish(run, a, partial, out)
})

const downloadArtifact = Effect.fnUntraced(function* (run: Run, a: Artifact, index: number, partial: string) {
  run.phase = "downloading"
  const url = downloadUrl(run.spec, a)
  const redactor = redactorFor(undefined)
  redactor.add(run.token)
  const budget = new Budget(run.dir, a.expectedSizeBytes)
  if (run.options.available !== undefined) budget.available = run.options.available
  const fields = eventFields(run, a, index)
  yield* download(run.client, {
    url,
    partial,
    expected: a.expectedSizeBytes,
    pinned: true,
    redactor,
    budget,
    wrapWriter: run.options.wrapWriter,
    progress: (n) =>
      Effect.sync(() =>
        run.report(
          event({
            ...fields,
            kind: "download-progress",
            downloaded: n,
            total: a.expectedSizeBytes,
            percent: Math.floor((n * 100) / a.expectedSizeBytes)
          })
        )
      )
  }).pipe(Effect.mapError((err) => downloadError(url, run.token, err)))
})

const GATED_STEPS = (src: string) =>
  `Failed to download model from ${src}.\n\nThis model is gated on Hugging Face. To download it:\n` +
  "1. Accept the model terms on Hugging Face (e.g., https://huggingface.co/google/gemma-3-27b-it)\n" +
  '2. Save your access token in the database: local-base configure --hf-token "your_token" (or set the HF_TOKEN environment variable)\n' +
  "3. Re-run the command."

/** What a failed download says: the gated-model steps when the source names one and no token was given. */
export const downloadError = (src: string, token: string, err: unknown): MessageError | InstallError => {
  const low = src.toLowerCase()
  if (token === "" && (low.includes("gemma") || low.includes("llama"))) {
    return new MessageError({ message: GATED_STEPS(printableASCII(src)), cause: err })
  }
  return new InstallError({ message: `Failed to download model from ${src}: ${errorText(err)}`, cause: err })
}
