// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Downloads (or copies) a plan's files into staging, checks sizes and checksums, inspects the result,
 * and publishes it. Nothing is executed and no backend is registered or installed.
 */
import { Data, Effect } from "effect"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { hfEndpoint, hfToken as resolveHfToken } from "../hub/settings.ts"
import { inspectFileSync, type Inspection, inspectVariantSync } from "../models/inspect.ts"
import {
  type Artifact,
  artifact,
  HASH_AUTHORITATIVE,
  HASH_OBSERVED,
  known,
  type Model,
  model,
  ROLE_COMPANION,
  ROLE_PROJECTOR,
  TASKS,
  validate,
  variant
} from "../models/model.ts"
import { FileSystemError, openOwnedRegularScoped } from "../safefile/safefile.ts"
import { rfc3339 } from "../shared/time.ts"
import { quoted } from "../termsafe/termsafe.ts"
import { newClient, refusal } from "./client.ts"
import {
  download,
  HTTPStatusError,
  IntegrityError,
  removeQuietly,
  ResumeError,
  sha256File,
  sizeOf,
  TransportError,
  TruncatedError
} from "./download.ts"
import { Budget, budgetFor, checkSpace, pruneStaging } from "./limits.ts"
import { importedDir, type Plan, progress as progressOf, type ReportProgress, stagingDir } from "./plan.ts"
import { AcquireError, redactorFor } from "./profiles.ts"
import { escapePath } from "./resolveText.ts"

/** What a person is told, in Progress.note. */
export const NOTE_CANNOT_RESUME = "This source can't be resumed, so the download started again."
export const NOTE_FETCHED_AGAIN = "A file did not match its checksum and was fetched again."

/** A trusted checksum did not match; nothing was published. */
export class HashMismatchError extends Data.TaggedError("HashMismatchError")<{
  readonly file: string
  readonly expected: string
  readonly actual: string
  readonly trust: string
}> {
  override get message() {
    return `${this.file} does not match its ${this.trust} checksum (expected ${this.expected}, got ${this.actual}); it was not published`
  }
}

const fail = (message: string) => new AcquireError({ message })

const sys = <A>(path: string, f: () => A): Effect.Effect<A, FileSystemError> =>
  Effect.try({ try: f, catch: (e) => FileSystemError.from(path, e) })

/** A download's failure as an import reports it; refusals and file system errors stay themselves. */
const importError = <E>(e: E) => {
  if (e instanceof HTTPStatusError) {
    return new AcquireError({ message: `download failed: HTTP ${e.code} from ${e.url ?? ""}`, cause: e })
  }
  if (
    e instanceof TransportError ||
    e instanceof TruncatedError ||
    e instanceof IntegrityError ||
    e instanceof ResumeError
  ) {
    return new AcquireError({ message: e.message, cause: e })
  }
  return e
}

/** A published import. */
export interface Result {
  readonly model: Model
  readonly dir: string
  readonly inspection: Inspection
}

/** An import whose files are in staging, checked and waiting to be published. */
export class Fetched {
  constructor(
    readonly staging: string,
    readonly dest: string,
    readonly model: Model,
    readonly inspection: Inspection,
    readonly progress: ReportProgress
  ) {}

  /**
   * Makes a fetched import a model. Hold the root's operation lease for this, not for the download,
   * which can take hours.
   */
  get publish(): Effect.Effect<Result, AcquireError | FileSystemError> {
    const f = this
    return Effect.gen(function* () {
      yield* f.progress(progressOf({ phase: "publish" }))
      const taken = fail(`a model with id ${f.model.id} is already imported; choose another id`)
      if (fs.existsSync(f.dest)) return yield* taken
      yield* sys(dirname(f.dest), () => fs.mkdirSync(dirname(f.dest), { recursive: true, mode: 0o700 }))
      yield* Effect.try({
        try: () => fs.renameSync(f.staging, f.dest),
        catch: (e) => fail(`publishing the files failed: ${FileSystemError.from(f.dest, e).message}`)
      })
      yield* f.progress(progressOf({ phase: "done" }))
      return { model: f.model, dir: f.dest, inspection: f.inspection } satisfies Result
    }).pipe(Effect.withSpan("acquire.publish"))
  }
}

/** Copies a local source into staging, within the budget. */
const copyFile = Effect.fn("acquire.copyFile")(function* (
  src: string,
  dst: string,
  budget: Budget,
  progress: (n: number) => Effect.Effect<void>
) {
  const input = yield* Effect.acquireRelease(
    sys(src, () => fs.openSync(src, "r")),
    (fd) => Effect.sync(() => fs.closeSync(fd))
  )
  const out = yield* openOwnedRegularScoped(dst, fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_TRUNC)
  const buf = new Uint8Array(1 << 20)
  let done = 0
  for (;;) {
    const n = yield* sys(src, () => fs.readSync(input, buf, 0, buf.length, null))
    if (n === 0) break
    yield* sys(dst, () => {
      for (let off = 0; off < n;) off += fs.writeSync(out, buf, off, n - off)
    })
    done += n
    yield* budget.check(done).pipe(Effect.tapError(() => Effect.sync(() => removeQuietly(dst))))
    yield* progress(done)
  }
}, Effect.scoped)

const stagedArtifact = Effect.fnUntraced(function* (
  p: Plan,
  f: Plan["files"][number],
  staging: string,
  client: Parameters<typeof download>[0],
  redactor: ReturnType<typeof redactorFor>,
  progress: ReportProgress
) {
  const final = join(staging, f.filename)
  if (!fs.existsSync(final)) {
    const partial = final + ".partial"
    const report = (n: number) =>
      progress(progressOf({ phase: "download", file: f.filename, done: n, total: f.sizeBytes }))
    const budget = budgetFor(p, staging, f.sizeBytes)
    if (f.local !== "") {
      yield* copyFile(f.local, partial, budget, report)
    } else {
      yield* download(client, {
        url: f.fetchUrl,
        partial,
        expected: f.sizeBytes,
        pinned: f.sha256 !== "",
        redactor,
        budget,
        onCannotResume: progress(progressOf({ phase: "download", file: f.filename, note: NOTE_CANNOT_RESUME })),
        progress: report
      }).pipe(Effect.mapError((e) => refusal(importError(e), p.onHost)))
    }
    yield* sys(partial, () => fs.renameSync(partial, final))
  }
  const size = yield* sys(final, () => fs.statSync(final).size)
  if (f.sizeBytes > 0 && size !== f.sizeBytes) {
    removeQuietly(final)
    return yield* fail(`${f.filename} is ${size} bytes, expected ${f.sizeBytes}; it was not published`)
  }
  yield* progress(progressOf({ phase: "verify", file: f.filename, done: size, total: size }))
  const sum = yield* sha256File(final)
  if (f.sha256 !== "" && f.sha256 !== sum) {
    removeQuietly(final)
    return yield* new HashMismatchError({ file: f.filename, expected: f.sha256, actual: sum, trust: f.hashTrust })
  }
  // Without a pin this is identity only: it proves which bytes were received, not who published them.
  return artifact({
    filename: f.filename,
    role: f.role,
    required: f.required,
    sizeBytes: size,
    source: f.source,
    sha256: sum,
    hashTrust: f.sha256 !== "" ? f.hashTrust : HASH_OBSERVED
  })
})

/** Roles come from the headers, not the file names: a projector is a file whose header says so. */
const inspectStaged = Effect.fnUntraced(function* (arts: ReadonlyArray<Artifact>, staging: string) {
  const out: Array<Artifact> = []
  for (const a of arts) {
    const found = inspectFileSync(join(staging, a.filename))
    if (found.refused) {
      removeQuietly(join(staging, a.filename))
      return yield* fail(`${a.filename} was not published: ${found.problem}`)
    }
    if (found.role === ROLE_PROJECTOR) out.push({ ...a, role: ROLE_PROJECTOR })
    else out.push(a.role === ROLE_PROJECTOR ? { ...a, role: ROLE_COMPANION } : a)
  }
  const v = variant({ id: "default", artifacts: out })
  const inspected = inspectVariantSync(v, staging)
  if (inspected.missing.length > 0) {
    return yield* fail(`the import is incomplete; missing: ${inspected.missing.join(", ")}`)
  }
  const precision = inspected.variant.precision
  const id = known(precision) ? precision.value.replaceAll("_", "-").toLowerCase() : v.id
  return { ...inspected, variant: { ...inspected.variant, id } } satisfies Inspection
})

/**
 * Downloads (or copies) the plan's files into staging, checks sizes and checksums, and inspects the
 * result. Nothing is a model until {@link Fetched.publish}.
 */
export const fetchPlan = Effect.fn("acquire.fetch")(function* (
  rootDir: string,
  p: Plan,
  progress: ReportProgress = () => Effect.void
) {
  if (p.files.length === 0) return yield* fail(`choose which file to import (${p.choices.join(", ")})`)
  if (p.task === "") {
    return yield* fail(`the source does not say what the model does; choose a task (${TASKS.join(", ")})`)
  }
  if (!TASKS.includes(p.task)) return yield* fail(`unknown task ${quoted(p.task)}`)
  const dest = importedDir(rootDir, p.id)
  if (fs.existsSync(dest)) return yield* fail(`a model with id ${p.id} is already imported; choose another id`)
  const staging = stagingDir(rootDir, p)
  yield* pruneStaging(rootDir, staging)
  yield* checkSpace(rootDir, p)
  yield* sys(staging, () => fs.mkdirSync(staging, { recursive: true, mode: 0o700 }))
  const redactor = redactorFor(p.profile)
  redactor.add(p.hfToken)
  const client = yield* newClient(p.profile, p.hfToken, p.hfOrigins, p.allowPrivate, yield* hfEndpoint)
  const arts: Array<Artifact> = []
  for (const f of p.files) arts.push(yield* stagedArtifact(p, f, staging, client, redactor, progress))
  yield* progress(progressOf({ phase: "inspect" }))
  const inspection = yield* inspectStaged(arts, staging)
  const vision = p.task === "chat" && inspection.variant.artifacts.some((a) => a.role === ROLE_PROJECTOR)
  const m = model({
    id: p.id,
    name: p.name,
    tasks: [p.task],
    capabilities: vision ? ["vision"] : [],
    origin: "import",
    license: p.license,
    createdAt: rfc3339(new Date()),
    sourceUrl: p.kind !== "url" ? p.display : "",
    variants: [inspection.variant]
  })
  const invalid = validate(m)
  if (invalid !== undefined) return yield* fail(invalid)
  return new Fetched(staging, dest, m, inspection, progress)
})

/** Fetches and publishes in one step. */
export const importPlan = Effect.fn("acquire.import")(function* (
  rootDir: string,
  p: Plan,
  progress: ReportProgress = () => Effect.void
) {
  const f = yield* fetchPlan(rootDir, p, progress)
  return yield* f.publish
})

/**
 * Downloads a variant's missing artifacts from their pinned Hugging Face sources into dir, checks
 * each against its authoritative size and sha256, and moves it into place. A file already there is
 * kept when its sha256 matches, and otherwise fetched again, with a Progress.note saying so.
 */
export const fetchPinned = Effect.fn("acquire.fetchPinned")(function* (
  dir: string,
  arts: ReadonlyArray<Artifact>,
  savedToken: string,
  progress: ReportProgress = () => Effect.void
) {
  yield* sys(dir, () => fs.mkdirSync(dir, { recursive: true, mode: 0o700 }))
  const staging = join(dir, ".staging")
  yield* sys(staging, () => fs.mkdirSync(staging, { recursive: true, mode: 0o700 }))
  const endpoint = yield* hfEndpoint
  const token = yield* resolveHfToken(savedToken)
  const redactor = redactorFor(undefined)
  redactor.add(token)
  const client = yield* newClient(undefined, token, [], false, endpoint)
  for (const a of arts) {
    const final = join(dir, a.filename)
    const have = sizeOf(final)
    if (have !== undefined && (a.sizeBytes === 0 || have === a.sizeBytes)) {
      if (a.sha256 === "") continue
      yield* progress(progressOf({ phase: "verify", file: a.filename, done: have, total: have }))
      const sum = yield* sha256File(final)
      if (sum === a.sha256.toLowerCase()) continue
      // The right size isn't the right file. The source is pinned, so what comes back is checked
      // below, and a second mismatch is an error naming the file.
      yield* progress(progressOf({ phase: "download", file: a.filename, note: NOTE_FETCHED_AGAIN }))
      yield* sys(final, () => fs.unlinkSync(final))
    }
    if (a.source.kind !== "huggingface" || a.source.repo === "" || a.source.revision === "" || a.sha256 === "") {
      return yield* fail(`${a.filename} has no pinned source to download it from`)
    }
    const partial = join(staging, a.filename + ".partial")
    yield* download(client, {
      url: `${endpoint}/${a.source.repo}/resolve/${a.source.revision}/${escapePath(a.source.path)}`,
      partial,
      expected: a.sizeBytes,
      pinned: true,
      redactor,
      budget: new Budget(staging, a.sizeBytes),
      progress: (n) => progress(progressOf({ phase: "download", file: a.filename, done: n, total: a.sizeBytes }))
    }).pipe(Effect.mapError(importError))
    const sum = yield* sha256File(partial)
    if (sum !== a.sha256.toLowerCase()) {
      removeQuietly(partial)
      return yield* new HashMismatchError({
        file: a.filename,
        expected: a.sha256,
        actual: sum,
        trust: HASH_AUTHORITATIVE
      })
    }
    yield* sys(partial, () => fs.renameSync(partial, final))
  }
  try {
    fs.rmdirSync(staging)
  } catch {
    // not empty, or already gone
  }
})
