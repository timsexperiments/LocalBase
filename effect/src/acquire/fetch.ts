// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Downloads (or copies) a plan's files into staging, checks sizes and checksums, inspects the
 * result, and publishes it (internal/acquire/fetch.go). Partial downloads resume. Nothing is executed
 * and no backend is registered or installed.
 */
import { Data, Effect } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import * as idle from "../idle/idle.ts"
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
import {
  FileSystemError,
  openOwnedRegularScoped,
  readOwnedRegular,
  UnsafeFileError,
  writePrivateAtomic
} from "../safefile/safefile.ts"
import { quoted } from "../termsafe/termsafe.ts"
import { type Client, newClient, redactErr, RefusedError, refusal } from "./client.ts"
import { Budget, budgetFor, checkSpace, pruneStaging } from "./limits.ts"
import { importedDir, type Plan, type Progress, progress as progressOf, stagingDir } from "./plan.ts"
import { AcquireError, hfEndpoint, type Redactor, redactorFor, redactUrl } from "./profiles.ts"
import { escapePath } from "./resolveText.ts"
import { rfc3339 } from "../shared/time.ts"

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

/** Runs a synchronous file system call, failing with its errno. */
/** Where Go's errno text (darwin, linux) differs from libuv's. */
const GO_ERRNO_TEXT: Record<string, { readonly darwin: string; readonly linux: string }> = {
  EXDEV: { darwin: "cross-device link", linux: "invalid cross-device link" },
  EISDIR: { darwin: "is a directory", linux: "is a directory" },
  EBUSY: { darwin: "resource busy", linux: "device or resource busy" },
  ENOTEMPTY: { darwin: "directory not empty", linux: "directory not empty" }
}

/** A failed rename as Go's *os.LinkError prints it: `rename old new: <errno text>`. */
export const renameErrorText = (from: string, to: string, e: unknown): string => {
  const code = typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : ""
  const known = GO_ERRNO_TEXT[code]
  const message = e instanceof Error ? e.message : String(e)
  // Node writes "CODE: text, rename 'a' -> 'b'"; the text is libuv's strerror.
  const libuv = /^[A-Z0-9]+: (.*?), rename /.exec(message)?.[1]
  const text = known !== undefined ? (process.platform === "linux" ? known.linux : known.darwin) : (libuv ?? message)
  return `rename ${from} ${to}: ${text}`
}

const sys = <A>(path: string, f: () => A): Effect.Effect<A, FileSystemError> =>
  Effect.try({ try: f, catch: (e) => FileSystemError.from(path, e) })

const sizeOf = (path: string): number | undefined => {
  try {
    return fs.statSync(path).size
  } catch {
    return undefined
  }
}

/** os.Stat succeeds. */
const exists = (path: string): boolean => fs.existsSync(path)

const removeQuietly = (path: string) => {
  try {
    fs.unlinkSync(path)
  } catch {
    // already gone
  }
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
    readonly progress: (p: Progress) => void
  ) {}

  /**
   * Makes a fetched import a model. Hold the root's operation lease for this, not for the download,
   * which can take hours.
   */
  get publish(): Effect.Effect<Result, AcquireError | FileSystemError> {
    const f = this
    return Effect.gen(function* () {
      f.progress(progressOf({ phase: "publish" }))
      if (exists(f.dest)) return yield* fail(`a model with id ${f.model.id} is already imported; choose another id`)
      yield* sys(dirname(f.dest), () => fs.mkdirSync(dirname(f.dest), { recursive: true, mode: 0o700 }))
      yield* Effect.try({
        try: () => fs.renameSync(f.staging, f.dest),
        catch: (e) => fail(`publishing the files failed: ${renameErrorText(f.staging, f.dest, e)}`)
      })
      f.progress(progressOf({ phase: "done" }))
      return { model: f.model, dir: f.dest, inspection: f.inspection } satisfies Result
    }).pipe(Effect.withSpan("acquire.publish"))
  }
}

/** sha256 of a file, in hex. */
export const fileSha256 = Effect.fn("acquire.fileSha256")(function* (path: string) {
  return yield* sys(path, () => {
    const fd = fs.openSync(path, "r")
    try {
      const h = createHash("sha256")
      const buf = new Uint8Array(1 << 20)
      for (;;) {
        const n = fs.readSync(fd, buf, 0, buf.length, null)
        if (n === 0) break
        h.update(buf.subarray(0, n))
      }
      return h.digest("hex")
    } finally {
      fs.closeSync(fd)
    }
  })
})

// ---- resuming

/**
 * What a download may rely on when it resumes. With a pin, the hash decides whether the bytes are
 * right, so joining them is safe. Without one, a resume needs the server's word that the object
 * hasn't changed. cannotResume says so to the person, once.
 */
export interface ResumeRule {
  readonly pinned: boolean
  readonly cannotResume?: () => void
}

/**
 * What identifies the object a partial began as, kept beside it: an ETag or a Last-Modified, as
 * If-Range takes them.
 */
type Validator = string

/** the server gave nothing to resume by */
const VALIDATOR_NONE = "none"
/** and the person has been told */
const VALIDATOR_NOTICED = "noticed"

const usable = (v: Validator) => v !== "" && v !== VALIDATOR_NONE && v !== VALIDATOR_NOTICED

export const validatorPath = (partial: string): string => partial + ".validator"

const readValidator = (partial: string): Effect.Effect<Validator> =>
  readOwnedRegular(validatorPath(partial)).pipe(
    Effect.map((b) => new TextDecoder().decode(b).trim()),
    Effect.orElseSucceed(() => "")
  )

/** Without it the next attempt starts over, which costs time and is safe. */
export const writeValidator = (partial: string, v: Validator): Effect.Effect<void> =>
  writePrivateAtomic(validatorPath(partial), v).pipe(Effect.ignore)

/** Without a partial, nothing reads it. */
const clearValidator = (partial: string) => removeQuietly(validatorPath(partial))

/** What a response offers. A weak ETag can't be used with If-Range. */
const validatorOf = (res: Response): Validator => {
  const tag = res.headers.get("etag") ?? ""
  if (tag !== "" && !tag.startsWith("W/")) return tag
  const modified = res.headers.get("last-modified") ?? ""
  return modified !== "" ? modified : VALIDATOR_NONE
}

const CONTENT_RANGE_RE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/

/** What can stop a download. */
export type DownloadError =
  AcquireError | RefusedError | FileSystemError | UnsafeFileError | ReturnType<typeof redactErr>

/** One request of a download: done, or start again. */
const attempt = (
  client: Client,
  url: string,
  partial: string,
  offset: number,
  validator: Validator,
  expected: number,
  red: Redactor | undefined,
  b: Budget,
  idleMs: number,
  progress: (n: number) => void
): Effect.Effect<"done" | "again", DownloadError> =>
  Effect.gen(function* () {
    const abort = yield* Effect.acquireRelease(
      Effect.sync(() => new AbortController()),
      (c) => Effect.sync(() => c.abort())
    )
    const headers: Record<string, string> = {}
    if (offset > 0) {
      headers["Range"] = `bytes=${offset}-`
      if (usable(validator)) headers["If-Range"] = validator
    }
    const answer = yield* Effect.tryPromise({
      try: () => client(url, { headers, signal: abort.signal, idleMs }),
      catch: (e) => redactErr(e, red)
    })
    const res = answer.response
    const drop = () => res.body?.cancel().catch(() => {})
    let flags = fs.constants.O_CREAT | fs.constants.O_WRONLY
    let done = offset
    if (res.status === 206 && offset > 0) {
      const m = CONTENT_RANGE_RE.exec(res.headers.get("content-range") ?? "")
      if (m === null || m[1] !== String(offset)) {
        drop()
        removeQuietly(partial)
        return "again" // the server resumed from somewhere else: start over
      }
      const now = validatorOf(res)
      if (usable(validator) && usable(now) && now !== validator) {
        // It ignored If-Range: these bytes belong to another object.
        drop()
        removeQuietly(partial)
        clearValidator(partial)
        return "again"
      }
      flags |= fs.constants.O_APPEND
    } else if (res.status === 200) {
      flags |= fs.constants.O_TRUNC // no resume support, or the object changed: start from zero
      done = 0
      const now = validatorOf(res)
      if (usable(now) || validator !== VALIDATOR_NOTICED) yield* writeValidator(partial, now)
    } else if (res.status === 416 && offset > 0) {
      drop()
      removeQuietly(partial)
      return "again"
    } else {
      drop()
      const shown = redactUrl(answer.url)
      return yield* fail(`download failed: HTTP ${res.status} from ${red === undefined ? shown : red.text(shown)}`)
    }
    const fd = yield* openOwnedRegularScoped(partial, flags)
    const reader = res.body?.getReader()
    let werr: DownloadError | undefined
    while (reader !== undefined) {
      const chunk = yield* Effect.result(
        Effect.tryPromise({ try: () => reader.read(), catch: (e) => redactErr(e, red) })
      )
      if (chunk._tag === "Failure") {
        werr = chunk.failure
        break
      }
      if (chunk.success.done) break
      const bytes = chunk.success.value
      const wrote = yield* Effect.result(
        sys(partial, () => {
          for (let off = 0; off < bytes.length;) off += fs.writeSync(fd, bytes, off)
        })
      )
      if (wrote._tag === "Failure") {
        werr = wrote.failure
        break
      }
      done += bytes.length
      if (expected > 0 && done > expected) {
        werr = fail(`the server sent more than the expected ${expected} bytes`)
        break
      }
      const within = yield* Effect.result(b.check(done))
      if (within._tag === "Failure") {
        werr = within.failure
        break
      }
      progress(done)
    }
    if (werr !== undefined) reader?.cancel().catch(() => {})
    if (werr instanceof RefusedError) {
      removeQuietly(partial) // it cannot finish, and it is what is using the space
      clearValidator(partial)
    }
    if (werr !== undefined) return yield* Effect.fail(werr)
    clearValidator(partial)
    return "done" as const
  }).pipe(Effect.scoped)

/** Fetches url into partial, resuming from its current size. */
export const download = Effect.fn("acquire.download")(function* (
  client: Client,
  url: string,
  partial: string,
  expected: number,
  red: Redactor | undefined,
  b: Budget,
  rule: ResumeRule,
  progress: (n: number) => void
) {
  const idleMs = yield* idle.timeout
  for (let i = 0; i < 2; i++) {
    let offset = sizeOf(partial) ?? 0
    if (expected > 0 && offset > expected) {
      removeQuietly(partial)
      offset = 0
    }
    if (expected > 0 && offset === expected) {
      clearValidator(partial)
      return
    }
    let validator = yield* readValidator(partial)
    if (offset > 0 && !usable(validator) && !rule.pinned) {
      // Nothing says this is still the object the partial began as, and no hash will catch it if it
      // isn't, so the two must not be joined.
      if (validator !== VALIDATOR_NOTICED) rule.cannotResume?.()
      removeQuietly(partial)
      offset = 0
      validator = VALIDATOR_NOTICED
      yield* writeValidator(partial, validator)
    }
    const outcome = yield* attempt(client, url, partial, offset, validator, expected, red, b, idleMs, progress)
    if (outcome === "done") return
  }
  return yield* fail("the server does not resume this download consistently")
})

/** Copies a local source into staging, within the budget. */
const copyFile = Effect.fn("acquire.copyFile")(function* (
  src: string,
  dst: string,
  b: Budget,
  progress: (n: number) => void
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
    const within = yield* Effect.result(b.check(done))
    if (within._tag === "Failure") {
      removeQuietly(dst)
      return yield* within.failure
    }
    progress(done)
  }
}, Effect.scoped)

/**
 * Downloads (or copies) the plan's files into staging, checks sizes and checksums, and inspects the
 * result. Nothing is a model until {@link Fetched.publish}.
 */
export const fetchPlan = Effect.fn("acquire.fetch")(function* (
  rootDir: string,
  p: Plan,
  progress: (p: Progress) => void = () => {}
) {
  if (p.files.length === 0) return yield* fail(`choose which file to import (${p.choices.join(", ")})`)
  if (p.task === "") {
    return yield* fail(`the source does not say what the model does; choose a task (${TASKS.join(", ")})`)
  }
  if (!TASKS.includes(p.task)) return yield* fail(`unknown task ${quoted(p.task)}`)
  const dest = importedDir(rootDir, p.id)
  if (exists(dest)) return yield* fail(`a model with id ${p.id} is already imported; choose another id`)
  const staging = stagingDir(rootDir, p)
  yield* pruneStaging(rootDir, staging)
  yield* checkSpace(rootDir, p)
  yield* sys(staging, () => fs.mkdirSync(staging, { recursive: true, mode: 0o700 }))
  const red = redactorFor(p.profile)
  red.add(p.hfToken)
  const client = yield* newClient(p.profile, p.hfToken, p.hfOrigins, p.allowPrivate, yield* hfEndpoint)
  const arts: Array<Artifact> = []
  for (const f of p.files) {
    const final = join(staging, f.filename)
    const report = (n: number) =>
      progress(progressOf({ phase: "download", file: f.filename, done: n, total: f.sizeBytes }))
    if (!exists(final)) {
      const partial = final + ".partial"
      if (f.local !== "") {
        yield* copyFile(f.local, partial, budgetFor(p, staging, f.sizeBytes), report)
      } else {
        yield* download(
          client,
          f.fetchUrl,
          partial,
          f.sizeBytes,
          red,
          budgetFor(p, staging, f.sizeBytes),
          {
            pinned: f.sha256 !== "",
            cannotResume: () => progress(progressOf({ phase: "download", file: f.filename, note: NOTE_CANNOT_RESUME }))
          },
          report
        ).pipe(Effect.mapError((e) => refusal(e, p.onHost)))
      }
      yield* sys(partial, () => fs.renameSync(partial, final))
    }
    const size = yield* sys(final, () => fs.statSync(final).size)
    if (f.sizeBytes > 0 && size !== f.sizeBytes) {
      removeQuietly(final)
      return yield* fail(`${f.filename} is ${size} bytes, expected ${f.sizeBytes}; it was not published`)
    }
    progress(progressOf({ phase: "verify", file: f.filename, done: size, total: size }))
    const sum = yield* fileSha256(final)
    if (f.sha256 !== "" && f.sha256 !== sum) {
      removeQuietly(final)
      return yield* new HashMismatchError({ file: f.filename, expected: f.sha256, actual: sum, trust: f.hashTrust })
    }
    // Without a pin this is identity only: it proves which bytes were received, not who published them.
    arts.push(
      artifact({
        filename: f.filename,
        role: f.role,
        required: f.required,
        sizeBytes: size,
        source: f.source,
        sha256: sum,
        hashTrust: f.sha256 !== "" ? f.hashTrust : HASH_OBSERVED
      })
    )
  }
  progress(progressOf({ phase: "inspect" }))
  // Roles come from the headers, not the file names: a projector is a file whose header says so.
  for (let i = 0; i < arts.length; i++) {
    const a = arts[i]
    if (a === undefined) continue
    const ff = inspectFileSync(join(staging, a.filename))
    if (ff.refused) {
      removeQuietly(join(staging, a.filename))
      return yield* fail(`${a.filename} was not published: ${ff.problem}`)
    }
    if (ff.role === ROLE_PROJECTOR) arts[i] = { ...a, role: ROLE_PROJECTOR }
    else if (a.role === ROLE_PROJECTOR) arts[i] = { ...a, role: ROLE_COMPANION }
  }
  const v = variant({ id: "default", artifacts: arts })
  const inspected = inspectVariantSync(v, staging)
  if (inspected.missing.length > 0) {
    return yield* fail(`the import is incomplete; missing: ${inspected.missing.join(", ")}`)
  }
  const precision = inspected.variant.precision
  const id = known(precision) ? precision.value.replaceAll("_", "-").toLowerCase() : v.id
  const inspection: Inspection = { ...inspected, variant: { ...inspected.variant, id } }
  const m = model({
    id: p.id,
    name: p.name,
    tasks: [p.task],
    capabilities: p.task === "chat" && arts.some((a) => a.role === ROLE_PROJECTOR) ? ["vision"] : [],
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
  progress: (p: Progress) => void = () => {}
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
  hfToken: string,
  progress: (p: Progress) => void = () => {}
) {
  yield* sys(dir, () => fs.mkdirSync(dir, { recursive: true, mode: 0o700 }))
  const staging = join(dir, ".staging")
  yield* sys(staging, () => fs.mkdirSync(staging, { recursive: true, mode: 0o700 }))
  const endpoint = yield* hfEndpoint
  const client = yield* newClient(undefined, hfToken, [], false, endpoint)
  for (const a of arts) {
    const final = join(dir, a.filename)
    const have = sizeOf(final)
    if (have !== undefined && (a.sizeBytes === 0 || have === a.sizeBytes)) {
      if (a.sha256 === "") continue
      progress(progressOf({ phase: "verify", file: a.filename, done: have, total: have }))
      const sum = yield* fileSha256(final)
      if (sum.toLowerCase() === a.sha256.toLowerCase()) continue
      // The right size isn't the right file. The source is pinned, so what comes back is checked
      // below, and a second mismatch is an error naming the file.
      progress(progressOf({ phase: "download", file: a.filename, note: NOTE_FETCHED_AGAIN }))
      yield* sys(final, () => fs.unlinkSync(final))
    }
    if (a.source.kind !== "huggingface" || a.source.repo === "" || a.source.revision === "" || a.sha256 === "") {
      return yield* fail(`${a.filename} has no pinned source to download it from`)
    }
    const url = `${endpoint}/${a.source.repo}/resolve/${a.source.revision}/${escapePath(a.source.path)}`
    const partial = join(staging, a.filename + ".partial")
    yield* download(
      client,
      url,
      partial,
      a.sizeBytes,
      redactorFor(undefined),
      new Budget(staging, a.sizeBytes),
      { pinned: true },
      (n) => progress(progressOf({ phase: "download", file: a.filename, done: n, total: a.sizeBytes }))
    )
    const sum = yield* fileSha256(partial)
    if (sum.toLowerCase() !== a.sha256.toLowerCase()) {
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
    // not empty, or gone: os.Remove's error, ignored
  }
})
