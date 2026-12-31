// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The one way a model file is downloaded, for catalog installs and imports alike. Bytes are appended
 * to a partial file, which survives a failure so the next attempt resumes it; bytes of two different
 * objects are never joined.
 */
import { Data, Effect } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { TextError } from "../cli/printable.ts"
import * as idle from "../idle/idle.ts"
import { FileSystemError, openOwnedRegularScoped, readOwnedRegular, writePrivateAtomic } from "../safefile/safefile.ts"
import { type Client, redactErr } from "./client.ts"
import type { Budget } from "./limits.ts"
import { type Redactor, redactUrl } from "./profiles.ts"

/** A download answered with a non-success status. url is redacted. */
export class HTTPStatusError extends Data.TaggedError("HTTPStatusError")<{
  readonly code: number
  readonly status: string
  readonly url?: string
}> {
  override get message() {
    return `HTTP ${this.code} ${this.status}`
  }
}

/** The bytes cannot be the expected file. */
export class IntegrityError extends Data.TaggedError("IntegrityError")<{
  readonly message: string
  /** What is wrong with a file on disk, as the rest of a sentence. */
  readonly why?: string
}> {
  /** Lets the CLI keep the message's line breaks; values in it are escaped where it's built. */
  get err(): TextError {
    return new TextError({ text: this.message })
  }
}

/** The connection ended before the whole file arrived. */
export class TruncatedError extends Data.TaggedError("TruncatedError")<{ readonly message: string }> {}

/** The request, or reading its answer, failed. The message is redacted; cause keeps the reason. */
export class TransportError extends Data.TaggedError("TransportError")<{
  readonly message: string
  readonly cause: unknown
}> {}

/** The server's answers to a resume don't add up to one object. */
export class ResumeError extends Data.TaggedError("ResumeError")<{ readonly message: string }> {}

/** Writes one chunk, throwing as fs.writeSync does. */
export type Writer = (chunk: Uint8Array) => void

export interface Download {
  readonly url: string
  readonly partial: string
  /** 0 when the source does not say how big the file is. */
  readonly expected: number
  /** A sha256 will be checked, so a resume needs no word from the server that the object is unchanged. */
  readonly pinned: boolean
  readonly redactor?: Redactor | undefined
  readonly budget?: Budget | undefined
  /** Said once, when a partial is discarded because nothing identifies what it began as. */
  readonly onCannotResume?: Effect.Effect<void> | undefined
  /** Bytes so far: at the start, with the first chunk, then at most every 250 ms, and at the end. */
  readonly progress?: ((done: number) => Effect.Effect<void>) | undefined
  readonly wrapWriter?: ((write: Writer) => Writer) | undefined
}

const PROGRESS_EVERY_MS = 250

const sys = <A>(path: string, f: () => A): Effect.Effect<A, FileSystemError> =>
  Effect.try({ try: f, catch: (e) => FileSystemError.from(path, e) })

export const sizeOf = (path: string): number | undefined => {
  try {
    return fs.statSync(path).size
  } catch {
    return undefined
  }
}

export const removeQuietly = (path: string) => {
  try {
    fs.unlinkSync(path)
  } catch {
    // already gone
  }
}

const removeIfEmpty = (path: string) => {
  if (sizeOf(path) === 0) removeQuietly(path)
}

/** Streams a file through sha256 without blocking the event loop; interrupting stops the read. */
export const sha256File = (path: string): Effect.Effect<string, FileSystemError> =>
  Effect.tryPromise({
    try: async (signal) => {
      const h = createHash("sha256")
      for await (const chunk of fs.createReadStream(path, { highWaterMark: 1 << 20, signal })) h.update(chunk as Buffer)
      return h.digest("hex")
    },
    catch: (e) => FileSystemError.from(path, e)
  }).pipe(Effect.withSpan("download.checksum"))

// ---- resuming

/** What identifies the object an unpinned partial began as (an ETag or Last-Modified), kept beside it. */
export const validatorPath = (partial: string): string => partial + ".validator"

/** The server gave nothing to resume by. */
const VALIDATOR_NONE = "none"
/** And the person has been told. */
const VALIDATOR_NOTICED = "noticed"

const usable = (v: string) => v !== "" && v !== VALIDATOR_NONE && v !== VALIDATOR_NOTICED

const readValidator = (partial: string): Effect.Effect<string> =>
  readOwnedRegular(validatorPath(partial)).pipe(
    Effect.map((b) => new TextDecoder().decode(b).trim()),
    Effect.orElseSucceed(() => "")
  )

/** Without it the next attempt starts over, which costs time and is safe. */
export const writeValidator = (partial: string, v: string): Effect.Effect<void> =>
  writePrivateAtomic(validatorPath(partial), v).pipe(Effect.ignore)

const clearValidator = (partial: string) => removeQuietly(validatorPath(partial))

/** What a response offers. A weak ETag can't be used with If-Range. */
const validatorOf = (res: Response): string => {
  const tag = res.headers.get("etag") ?? ""
  if (tag !== "" && !tag.startsWith("W/")) return tag
  return res.headers.get("last-modified") || VALIDATOR_NONE
}

// ---- framing

const CONTENT_RANGE_RE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/

/** The body's declared length, or undefined when there is none that can be compared with the file's. */
const contentLength = (h: Headers): number | undefined => {
  const raw = h.get("content-length")
  if (raw === null || h.has("content-encoding") || !/^\d+$/.test(raw)) return undefined
  return Number(raw)
}

/** Whether a 206 describes exactly the rest of the expected file from offset. */
const resumesAt = (h: Headers, offset: number, expected: number): boolean => {
  const m = CONTENT_RANGE_RE.exec(h.get("content-range") ?? "")
  if (m === null) return false
  const [start, end] = [Number(m[1]), Number(m[2])]
  const total = m[3] === "*" ? undefined : Number(m[3])
  if (start !== offset || end < start || (total !== undefined && end >= total)) return false
  if (expected > 0 && total !== expected) return false
  const length = contentLength(h)
  return length === undefined || length === end - start + 1
}

// ---- one request

/**
 * "restart" asks for the whole object again. The partial is left alone until a full answer replaces
 * it, unless it belongs to another object.
 */
const attempt = Effect.fnUntraced(function* (client: Client, d: Download, offset: number, validator: string) {
  const { partial, expected } = d
  const headers: Record<string, string> = {}
  if (offset > 0) {
    headers["Range"] = `bytes=${offset}-`
    if (usable(validator)) headers["If-Range"] = validator
  }
  const idleMs = yield* idle.timeout
  const transport = (cause: unknown) => new TransportError({ message: redactErr(cause, d.redactor).message, cause })
  const abort = yield* Effect.acquireRelease(
    Effect.sync(() => new AbortController()),
    (c) => Effect.sync(() => c.abort())
  )
  // The wait for an answer can be long, so it must stay interruptible.
  const answer = yield* Effect.tryPromise({
    try: (signal) => client(d.url, { headers, signal: AbortSignal.any([signal, abort.signal]), idleMs }),
    catch: transport
  }).pipe(Effect.tapError(() => Effect.sync(() => removeIfEmpty(partial))))
  const res = answer.response
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => (res.bodyUsed ? undefined : res.body?.cancel().catch(() => {})))
  )

  let flags = fs.constants.O_CREAT | fs.constants.O_WRONLY
  let done = offset
  if (res.status === 206 && offset > 0) {
    if (!resumesAt(res.headers, offset, expected)) return "restart" as const
    const now = validatorOf(res)
    if (usable(validator) && usable(now) && now !== validator) {
      // It ignored If-Range: these bytes belong to another object.
      removeQuietly(partial)
      clearValidator(partial)
      return "restart" as const
    }
    flags |= fs.constants.O_APPEND
  } else if (res.status === 416 && offset > 0) {
    removeQuietly(partial)
    return "restart" as const
  } else if (res.status === 200) {
    const length = contentLength(res.headers)
    if (expected > 0 && length !== undefined && length !== expected) {
      removeIfEmpty(partial)
      return yield* new IntegrityError({ message: `Content-Length ${length} does not match the size ${expected}` })
    }
    flags |= fs.constants.O_TRUNC
    done = 0
    const now = validatorOf(res)
    if (!d.pinned && (usable(now) || validator !== VALIDATOR_NOTICED)) yield* writeValidator(partial, now)
  } else if (res.status === 206) {
    return yield* new ResumeError({ message: "the server does not resume this download consistently" })
  } else {
    removeIfEmpty(partial)
    const shown = redactUrl(answer.url)
    return yield* new HTTPStatusError({
      code: res.status,
      status: res.statusText,
      url: d.redactor === undefined ? shown : d.redactor.text(shown)
    })
  }

  const fd = yield* openOwnedRegularScoped(partial, flags)
  const raw: Writer = (chunk) => {
    for (let off = 0; off < chunk.length;) off += fs.writeSync(fd, chunk, off)
  }
  const write = d.wrapWriter?.(raw) ?? raw
  let reported = 0
  if (d.progress !== undefined) yield* d.progress(done)
  const reader = res.body?.getReader()
  yield* Effect.addFinalizer(() => Effect.promise(async () => reader?.cancel().catch(() => {})))
  while (reader !== undefined) {
    const chunk = yield* Effect.tryPromise({ try: () => reader.read(), catch: transport })
    if (chunk.done) break
    done += chunk.value.length
    if (expected > 0 && done > expected) {
      return yield* new IntegrityError({ message: `downloaded size exceeds the expected ${expected} bytes` })
    }
    yield* sys(partial, () => write(chunk.value))
    if (d.budget !== undefined) {
      yield* d.budget.check(done).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            removeQuietly(partial) // it cannot finish, and it is what is using the space
            clearValidator(partial)
          })
        )
      )
    }
    if (Date.now() - reported >= PROGRESS_EVERY_MS) {
      reported = Date.now()
      if (d.progress !== undefined) yield* d.progress(done)
    }
  }
  if (expected > 0 && done < expected) {
    return yield* new TruncatedError({ message: `download ended at ${done} bytes; expected ${expected}` })
  }
  if (d.progress !== undefined) yield* d.progress(done)
  clearValidator(partial)
  return "done" as const
}, Effect.scoped)

/** Fetches d.url into d.partial, resuming from its current size. The caller verifies and publishes. */
export const download = Effect.fn("download.file")(function* (client: Client, d: Download) {
  const { partial, expected } = d
  yield* Effect.annotateCurrentSpan({
    "server.address": new URL(d.url).hostname,
    ...(expected > 0 ? { "localbase.download.bytes": expected } : {})
  })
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
    let validator = d.pinned ? "" : yield* readValidator(partial)
    if (offset > 0 && !d.pinned && !usable(validator)) {
      // Nothing says this is still the object the partial began as, and no hash will catch it.
      if (validator !== VALIDATOR_NOTICED && d.onCannotResume !== undefined) yield* d.onCannotResume
      removeQuietly(partial)
      offset = 0
      validator = VALIDATOR_NOTICED
      yield* writeValidator(partial, validator)
    }
    // After a refused resume, ask for the whole object.
    const outcome = yield* attempt(client, d, i === 0 ? offset : 0, validator)
    if (outcome === "done") return
  }
  return yield* new ResumeError({ message: "the server does not resume this download consistently" })
})
