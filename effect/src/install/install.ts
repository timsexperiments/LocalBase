// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Downloads catalog model artifacts (internal/install): resumable, size- and sha256-checked against
 * the catalog, published by rename. It shares the `.checksums.json` continuity cache and its SQLite
 * lock with the Go and TS builds.
 */
import { Database } from "bun:sqlite"
import { Cause, Config, Duration, Effect, Semaphore } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { parseUrl } from "../catalog/annotations.ts"
import { downloadUrl, requiredBytes } from "../catalog/download.ts"
import { type Artifact, primary, type SpecFields } from "../catalog/spec.ts"
import * as idle from "../idle/idle.ts"
import * as netguard from "../netguard/netguard.ts"
import { compareBytes } from "../structuredoutput/gojson.ts"
import {
  checkOwnedRegular,
  FileSystemError,
  openOwnedRegular,
  UnsafeFileError,
  writePrivateChecked
} from "../safefile/safefile.ts"
import { goQuote, printable, printableASCII } from "../termsafe/termsafe.ts"
import {
  BodyReadError,
  DiskSpaceError,
  HTTPStatusError,
  InstallError,
  IntegrityError,
  InterruptedError,
  MessageError,
  RequestError,
  TruncatedError
} from "./reason.ts"

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/** Install progress (TS ModelInstallEvent). Fields a kind doesn't use hold their zero values. */
export interface Event {
  /** started | download-progress | verification-started | verification-completed | completed | failed */
  readonly kind: string
  readonly modelId: string
  readonly artifactCount: number
  readonly filename: string
  readonly index: number
  readonly downloaded: number
  readonly total: number
  readonly percent: number
  /** cached-identity | sha256 */
  readonly verification: string
  /** preparing | downloading | verifying | publishing (failed) */
  readonly phase: string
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
  err: undefined,
  ...fields
})

/** Writes one chunk of a download, throwing as fs.writeSync does. */
export type Writer = (chunk: Uint8Array) => void

/** What hashes a file for verifying: {@link sha256File} by default. */
export type Hash = (path: string) => Effect.Effect<string, FileSystemError>

/** What configures an install. */
export interface Options {
  readonly weightBudget?: number | undefined
  /** The Hugging Face token; HF_TOKEN when empty. */
  readonly hfToken?: string
  readonly report?: (e: Event) => void
  /** The fetch downloads go through (Go's Client). netguard's, kept to the policy, by default. */
  readonly fetch?: Fetch
  /**
   * Lets a catalog entry's source be at a private address. Without it a download reaches public
   * addresses only (with no fetch given).
   */
  readonly allowPrivate?: boolean
  /** Overrides the free-disk probe (tests). A failure skips the check, as Go ignores the probe's error. */
  readonly available?: (dir: string) => Effect.Effect<number, unknown>
  /** Wraps the write a download makes (tests: a full disk). */
  readonly wrapWriter?: (write: Writer) => Writer
  /** Runs between the rename and the new record (tests). */
  readonly beforeRecord?: () => void
  /** What verifying hashes with (tests count the full hashes). */
  readonly hash?: Hash
  /**
   * The install's deadline (Go's context deadline), waiting for the model's lock included. Passing it
   * fails the install with a TimeoutError, and the failed event carries one too (reason timeout). An
   * Effect.timeout around the install interrupts it instead: the event then says interrupted.
   */
  readonly timeoutMs?: number
}

const GIB = 1 << 30

/**
 * fmt's `%.2f` for a non-negative finite x: the exact binary value rounded half to even. toFixed
 * rounds a tie up; the only ties at two decimals are odd eighths (x.125, x.375, x.625, x.875).
 */
export const goFixed2 = (x: number): string => {
  const eighths = x * 8 // exact: a power of two
  if (Number.isInteger(eighths) && eighths % 2 === 1 && x < 2 ** 50) {
    const below = Math.floor(x * 100) // exact: x * 100 is a whole number and a half
    const cents = below % 2 === 0 ? below : below + 1
    return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`
  }
  return x.toFixed(2)
}

/** Go's context.DeadlineExceeded text. */
const DEADLINE = "context deadline exceeded"

/** Runs a synchronous file system call, failing with its errno. */
const sys = <A>(path: string, f: () => A): Effect.Effect<A, FileSystemError | UnsafeFileError> =>
  Effect.try({ try: f, catch: (e) => (e instanceof UnsafeFileError ? e : FileSystemError.from(path, e)) })

const removeQuietly = (path: string) => {
  try {
    fs.unlinkSync(path)
  } catch {
    // os.Remove's error, ignored as Go ignores it
  }
}

const size = (path: string): number | undefined => {
  try {
    return fs.statSync(path).size
  } catch {
    return undefined
  }
}

/** The space available to an unprivileged user at the deepest existing ancestor of dir. */
export const freeBytes = Effect.fn("install.freeBytes")(function* (dir: string) {
  let d = dir
  for (;;) {
    if (fs.existsSync(d)) break
    const parent = dirname(d)
    if (parent === d) break
    d = parent
  }
  const st = yield* sys(d, () => fs.statfsSync(d))
  return Number(st.bavail) * Number(st.bsize)
})

// ---- one writer per model

const modelLocks = new Map<string, Semaphore.Semaphore>()

/**
 * Runs effect holding the in-process lock for key. Waiting for it is interruptible, as Go's
 * lockModel gives up when its context ends.
 */
export const withModelLock = <A, E, R>(key: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    let sem = modelLocks.get(key)
    if (sem === undefined) {
      sem = Semaphore.makeUnsafe(1)
      modelLocks.set(key, sem)
    }
    return sem.withPermits(1)(effect)
  })

// ---- installing

interface Phase {
  remaining?: number | undefined
  current: string
}

/**
 * Installs every artifact of s into dir and returns the primary path. A management install can
 * overlap the --install-missing hook for the same model: the second waits for the first, then
 * verifies what it downloaded.
 */
export const model = Effect.fn("install.model")(function* (s: SpecFields, dir: string, o: Options = {}) {
  const deadline = { passed: false }
  const install = withModelLock(join(dir, s.modelId), installModel(s, dir, o, deadline))
  if (o.timeoutMs === undefined) return yield* install
  // The timer marks the deadline passed before the race interrupts the install, so the install's
  // failed event can tell a deadline from a cancellation, as Go's ctx.Err() does.
  const timer = Effect.sleep(Duration.millis(o.timeoutMs)).pipe(
    Effect.andThen(
      Effect.suspend(() => {
        deadline.passed = true
        return Effect.fail(new Cause.TimeoutError(DEADLINE))
      })
    )
  )
  return yield* Effect.raceFirst(install, timer)
})

const installModel = (s: SpecFields, dir: string, o: Options, deadline: { readonly passed: boolean }) => {
  const report = o.report ?? (() => {})
  const phase: Phase = { current: "preparing", remaining: o.weightBudget }
  const failed = (err: unknown) =>
    Effect.sync(() => report(event({ kind: "failed", modelId: s.modelId, phase: phase.current, err })))
  return Effect.gen(function* () {
    for (const a of s.artifacts) {
      if (a.expectedSizeBytes <= 0 || a.sha256 === "") {
        return yield* new InstallError({
          message: `Managed model ${s.modelId} is missing authoritative size and SHA-256 metadata; installation is disabled until the catalog is repaired.`
        })
      }
    }
    yield* sys(dir, () => fs.mkdirSync(dir, { recursive: true, mode: 0o700 }))
    const free = yield* Effect.result((o.available ?? freeBytes)(dir))
    if (free._tag === "Success") {
      const need = yield* requiredBytes(s, dir)
      if (free.success < need) {
        return yield* new DiskSpaceError({
          message: `Insufficient disk space to install ${goQuote(s.modelId)}: requires ${goFixed2(need / GIB)} GiB, ${goFixed2(free.success / GIB)} GiB available at ${dir}.`
        })
      }
    }
    report(event({ kind: "started", modelId: s.modelId, artifactCount: s.artifacts.length }))
    const base = o.fetch ?? netguard.makeFetch({ allowPrivate: o.allowPrivate === true })
    const fetch = idle.idleFetch(base, yield* idle.timeout)
    let index = 0
    for (const a of s.artifacts) {
      index++
      yield* artifact(s, a, dir, index, o, fetch, report, phase)
    }
    report(event({ kind: "completed", modelId: s.modelId }))
    return join(dir, primary(s)?.filename ?? "")
  }).pipe(
    Effect.tapError(failed),
    Effect.onInterrupt(() => failed(deadline.passed ? new Cause.TimeoutError(DEADLINE) : new InterruptedError()))
  )
}

const artifact = Effect.fnUntraced(function* (
  s: SpecFields,
  a: Artifact,
  dir: string,
  index: number,
  o: Options,
  fetch: Fetch,
  report: (e: Event) => void,
  phase: Phase
) {
  const out = join(dir, a.filename)
  const partial = out + ".partial"
  const ev = { modelId: s.modelId, filename: a.filename, index, artifactCount: s.artifacts.length }
  const verify = (path: string) =>
    Effect.gen(function* () {
      phase.current = "verifying"
      report(event({ ...ev, kind: "verification-started" }))
      const how = yield* verifyWith(path, a, dir, o.hash)
      report(event({ ...ev, kind: "verification-completed", verification: how }))
    })
  const verified = (path: string) => Effect.match(verify(path), { onFailure: () => false, onSuccess: () => true })
  phase.current = "preparing"
  const existing = size(out)
  if (existing !== undefined) {
    if (existing < a.expectedSizeBytes) {
      // A truncated final file becomes the partial download to resume. A failure here is reported
      // rather than downloaded past: the bytes are this model's, and the directory they're in is
      // about to be written to.
      const p = size(partial)
      if (p === undefined) {
        yield* sys(out, () => fs.renameSync(out, partial))
      } else if (p > a.expectedSizeBytes || existing > p) {
        removeQuietly(partial)
        yield* sys(out, () => fs.renameSync(out, partial))
      } else {
        removeQuietly(out)
      }
    } else {
      if (yield* verified(out)) return
      if (phase.remaining !== undefined && a.expectedSizeBytes > phase.remaining)
        return yield* new InstallError({
          message: "Existing model failed verification. Replacement exceeds the weight budget."
        })
      phase.current = "preparing"
      removeQuietly(out)
      removeQuietly(partial)
    }
  }
  // Before anything reads its size or hashes it: a link here could otherwise be verified by what it
  // points at and then published as the model.
  yield* checkOwnedRegular(partial)
  const p = size(partial)
  if (p !== undefined) {
    if (p > a.expectedSizeBytes) {
      removeQuietly(partial)
    } else if (p === a.expectedSizeBytes) {
      if (yield* verified(partial)) {
        phase.current = "publishing"
        return yield* publish(partial, out, a, dir, o)
      }
      phase.current = "preparing"
      removeQuietly(partial)
    }
  }
  if (phase.remaining !== undefined) {
    if (a.expectedSizeBytes > phase.remaining)
      return yield* new InstallError({
        message: "Additional model files exceed the weight budget. Review the plan and file integrity."
      })
    phase.remaining -= a.expectedSizeBytes
  }
  phase.current = "downloading"
  const src = downloadUrl(s, a)
  let token = o.hfToken ?? ""
  if (token === "") token = yield* Config.String("HF_TOKEN").pipe(Effect.orElseSucceed(() => ""))
  yield* download(src, partial, a.expectedSizeBytes, token, fetch, o.wrapWriter, (n) =>
    report(
      event({
        ...ev,
        kind: "download-progress",
        downloaded: n,
        total: a.expectedSizeBytes,
        percent: Math.floor((n * 100) / a.expectedSizeBytes)
      })
    )
  ).pipe(Effect.mapError((err) => downloadError(src, token, err)))
  yield* verify(partial).pipe(Effect.tapError(() => Effect.sync(() => removeQuietly(partial))))
  phase.current = "publishing"
  return yield* publish(partial, out, a, dir, o)
})

/**
 * Moves a verified partial to its final name, and records the file's identity again: the rename
 * changes ctime, so otherwise the next verify, which starts every video runtime, would hash the whole
 * model a second time. ctime stays in the identity, since it is what notices a rewrite that restores
 * size, inode and mtime.
 */
const publish = (partial: string, out: string, a: Artifact, dir: string, o: Options) =>
  Effect.gen(function* () {
    yield* sys(partial, () => fs.renameSync(partial, out))
    o.beforeRecord?.()
    yield* recordPublished(out, a, dir)
  })

/**
 * Updates the record only if this is still the file that was hashed: same inode, size and mtime as
 * when it was verified. Anything else, failing to write included, leaves the old record, which costs
 * one extra hash and nothing more.
 */
const recordPublished = (out: string, a: Artifact, dir: string): Effect.Effect<void> =>
  withCacheLock(
    dir,
    Effect.gen(function* () {
      const c = readCache(dir)
      const e = c.entries.get(a.filename)
      if (
        e === undefined ||
        e.authoritativeSha256.toLowerCase() !== a.sha256.toLowerCase() ||
        e.expectedSizeBytes !== a.expectedSizeBytes
      ) {
        return
      }
      const now = identityOrUndefined(out)
      if (
        now === undefined ||
        now.ino !== e.file.ino ||
        now.dev !== e.file.dev ||
        now.size !== e.file.size ||
        now.mtimeMs !== e.file.mtimeMs
      ) {
        return
      }
      c.entries.set(a.filename, { ...e, file: now })
      yield* writeCache(dir, c)
    })
  ).pipe(Effect.ignore)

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
  const text = err instanceof Error ? err.message : String(err)
  return new InstallError({ message: `Failed to download model from ${src}: ${text}`, cause: err })
}

const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/

/** strconv.ParseInt(s, 10, 64). */
const parseInt64 = (s: string): number | undefined => {
  if (!/^[+-]?[0-9]+$/.test(s)) return undefined
  const n = BigInt(s)
  return n >= -(1n << 63n) && n < 1n << 63n ? Number(n) : undefined
}

/**
 * Checks the response framing: 200 without Content-Range for a new file, 206 with a Content-Range
 * that starts at offset to resume.
 */
export const checkFraming = (
  status: number,
  headers: Headers,
  offset: number,
  expected: number
): InstallError | IntegrityError | undefined => {
  let length = -1
  const h = headers.get("content-length")
  if (h !== null && h !== "") {
    const v = parseInt64(h)
    if (v === undefined || v < 0) return new InstallError({ message: `Invalid Content-Length header ${goQuote(h)}` })
    length = v
  }
  const cr = headers.get("content-range") ?? ""
  if (offset === 0) {
    if (status !== 200 || cr !== "") {
      return new InstallError({
        message: `Expected an HTTP 200 response without Content-Range for a new download, received ${status}`
      })
    }
    if (length >= 0 && length !== expected) {
      return new IntegrityError({ message: `Content-Length ${length} does not match authoritative size ${expected}` })
    }
    return undefined
  }
  if (status !== 206 || cr === "") {
    return new InstallError({
      message: `Expected an HTTP 206 response with Content-Range for a resumed download, received ${status}`
    })
  }
  const m = CONTENT_RANGE.exec(cr)
  if (m === null) return new InstallError({ message: `Invalid Content-Range header ${goQuote(cr)}` })
  const start = parseInt64(m[1] ?? "") ?? 0
  const end = parseInt64(m[2] ?? "") ?? 0
  const total = parseInt64(m[3] ?? "") ?? 0
  if (start !== offset || end < start || end >= total || total !== expected) {
    return new InstallError({
      message: `Content-Range ${cr} does not describe bytes ${offset}-${expected - 1}/${expected}`
    })
  }
  if (length >= 0 && length !== end - start + 1) {
    return new InstallError({
      message: `Content-Length ${length} does not match Content-Range size ${end - start + 1}`
    })
  }
  return undefined
}

const removeIfEmpty = (p: string) => {
  if (size(p) === 0) removeQuietly(p)
}

/** A failure thrown inside the read loop, kept as it is. */
const KEPT = (e: unknown) => e instanceof IntegrityError || e instanceof FileSystemError || e instanceof BodyReadError

/**
 * Appends to partial from its current size, checking the response framing. The fetch is used as
 * given: callers wrap it with idle's limit. progress gets the bytes so far, at most every 250 ms and
 * at the end.
 */
export const download = Effect.fn("install.download")(function* (
  src: string,
  partial: string,
  expected: number,
  token: string,
  fetch: Fetch,
  wrap: ((write: Writer) => Writer) | undefined,
  progress: (n: number) => void
) {
  const offset = size(partial) ?? 0
  const headers = new Headers()
  const u = parseUrl(src)
  if (token !== "" && u !== undefined && u.scheme === "https" && u.host === "huggingface.co") {
    headers.set("Authorization", "Bearer " + token)
  }
  if (offset > 0) headers.set("Range", `bytes=${offset}-`)
  // The request stays interruptible: an acquire is not, and the wait for an answer can be long.
  const res = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: (signal) => fetch(src, { headers, signal }),
      catch: (cause) => new RequestError({ cause })
    }).pipe(
      Effect.tapError(() => Effect.sync(() => removeIfEmpty(partial))),
      Effect.interruptible
    ),
    (r) =>
      Effect.promise(() => (r.bodyUsed ? Promise.resolve() : (r.body?.cancel() ?? Promise.resolve())).catch(() => {}))
  )
  if (res.status < 200 || res.status > 299) {
    removeIfEmpty(partial)
    return yield* new HTTPStatusError({ code: res.status, status: res.statusText })
  }
  const framing = checkFraming(res.status, res.headers, offset, expected)
  if (framing !== undefined) {
    removeIfEmpty(partial)
    return yield* framing
  }
  const fd = yield* openOwnedRegular(partial, fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_APPEND)
  let open = true
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      if (open) fs.closeSync(fd)
    })
  )
  const raw: Writer = (chunk) => {
    for (let off = 0; off < chunk.length;) off += fs.writeSync(fd, chunk, off)
  }
  const write = wrap !== undefined ? wrap(raw) : raw
  let n = offset
  progress(n)
  if (res.body !== null) {
    const body = res.body
    yield* Effect.tryPromise({
      try: async (signal) => {
        const reader = body.getReader()
        const stop = () => reader.cancel(signal.reason).catch(() => {})
        signal.addEventListener("abort", stop, { once: true })
        let last = 0
        try {
          for (;;) {
            let chunk: Awaited<ReturnType<typeof reader.read>>
            try {
              chunk = await reader.read()
            } catch (cause) {
              throw new BodyReadError({ cause })
            }
            if (chunk.done) break
            const k = chunk.value.length
            if (k === 0) continue
            n += k
            if (n > expected) {
              throw new IntegrityError({ message: `downloaded size exceeds authoritative size ${expected}` })
            }
            try {
              write(chunk.value)
            } catch (e) {
              throw FileSystemError.from(partial, e)
            }
            if (Date.now() - last > 250 || n === expected) {
              progress(n)
              last = Date.now()
            }
          }
        } catch (e) {
          await reader.cancel(e).catch(() => {})
          throw e
        } finally {
          signal.removeEventListener("abort", stop)
        }
      },
      catch: (e) =>
        KEPT(e) ? (e as IntegrityError | FileSystemError | BodyReadError) : new BodyReadError({ cause: e }) // KEPT narrows these three
    })
  }
  open = false
  yield* sys(partial, () => fs.closeSync(fd))
  if (n !== expected)
    return yield* new TruncatedError({ message: `download ended at ${n} bytes; expected ${expected}` })
}, Effect.scoped)

// ---- verification and the continuity cache

/** What a file was when it was verified. */
export interface Identity {
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly dev: number
  readonly ino: number
}

interface CacheEntry {
  readonly authoritativeSha256: string
  readonly expectedSizeBytes: number
  readonly file: Identity
}

interface CacheFile {
  readonly version: number
  readonly entries: Map<string, CacheEntry>
}

/** Go's float64(sec)*1e3 + float64(nsec)/1e6, from a time in nanoseconds. */
const millis = (ns: bigint): number => Number(ns / 1_000_000_000n) * 1e3 + Number(ns % 1_000_000_000n) / 1e6

const identityOf = (st: fs.BigIntStats): Identity => ({
  size: Number(st.size),
  mtimeMs: millis(st.mtimeNs),
  ctimeMs: millis(st.ctimeNs),
  dev: Number(st.dev),
  ino: Number(st.ino)
})

const fileIdentity = (path: string) => sys(path, () => identityOf(fs.statSync(path, { bigint: true })))

const identityOrUndefined = (path: string): Identity | undefined => {
  try {
    return identityOf(fs.statSync(path, { bigint: true }))
  } catch {
    return undefined
  }
}

const sameIdentity = (a: Identity, b: Identity) =>
  a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.dev === b.dev && a.ino === b.ino

const CACHE_NAME = ".checksums.json"

const emptyCache = (): CacheFile => ({ version: 1, entries: new Map() })

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** encoding/json's field match: the exact key, else one equal under case folding. */
const field = (o: Record<string, unknown>, name: string): unknown => {
  if (Object.hasOwn(o, name)) return o[name]
  const fold = name.toLowerCase()
  const k = Object.keys(o).find((key) => key.toLowerCase() === fold)
  return k === undefined ? undefined : o[k]
}

class Bad extends Error {}

const asString = (v: unknown): string => {
  if (v === undefined || v === null) return ""
  if (typeof v !== "string") throw new Bad()
  return v
}
const asInt = (v: unknown, unsigned = false): number => {
  if (v === undefined || v === null) return 0
  if (typeof v !== "number" || !Number.isInteger(v) || (unsigned && v < 0)) throw new Bad()
  return v
}
const asFloat = (v: unknown): number => {
  if (v === undefined || v === null) return 0
  if (typeof v !== "number") throw new Bad()
  return v
}
const asObject = (v: unknown): Record<string, unknown> => {
  if (v === undefined || v === null) return {}
  if (!isObject(v)) throw new Bad()
  return v
}

/**
 * The cache as Go's json.Unmarshal reads it into its struct: any value of the wrong type, a version
 * other than 1 or no entries makes it empty.
 */
const readCache = (dir: string): CacheFile => {
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(join(dir, CACHE_NAME), "utf8"))
  } catch {
    return emptyCache()
  }
  try {
    if (!isObject(raw)) return emptyCache()
    const version = asInt(field(raw, "version"))
    const rawEntries = field(raw, "entries")
    if (version !== 1 || rawEntries === undefined || rawEntries === null) return emptyCache()
    const entries = new Map<string, CacheEntry>()
    for (const [name, v] of Object.entries(asObject(rawEntries))) {
      const e = asObject(v)
      const f = asObject(field(e, "file"))
      entries.set(name, {
        authoritativeSha256: asString(field(e, "authoritativeSha256")),
        expectedSizeBytes: asInt(field(e, "expectedSizeBytes")),
        file: {
          size: asInt(field(f, "size")),
          mtimeMs: asFloat(field(f, "mtimeMs")),
          ctimeMs: asFloat(field(f, "ctimeMs")),
          dev: asInt(field(f, "dev"), true),
          ino: asInt(field(f, "ino"), true)
        }
      })
    }
    return { version, entries }
  } catch (e) {
    if (e instanceof Bad) return emptyCache()
    throw e
  }
}

const HTML_ESCAPES = /[<>&\u2028\u2029]/g

/** json.MarshalIndent(c, "", "  "): struct fields in order, the entries map's keys sorted. */
const cacheText = (c: CacheFile): string => {
  const entries: Record<string, unknown> = {}
  for (const name of [...c.entries.keys()].sort(compareBytes)) {
    const e = c.entries.get(name)
    if (e === undefined) continue
    Object.defineProperty(entries, name, {
      value: {
        authoritativeSha256: e.authoritativeSha256,
        expectedSizeBytes: e.expectedSizeBytes,
        file: { size: e.file.size, mtimeMs: e.file.mtimeMs, ctimeMs: e.file.ctimeMs, dev: e.file.dev, ino: e.file.ino }
      },
      enumerable: true,
      writable: true,
      configurable: true
    })
  }
  return JSON.stringify({ version: c.version, entries }, null, 2).replace(
    HTML_ESCAPES,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`
  )
}

const writeCache = (dir: string, c: CacheFile) => writePrivateChecked(join(dir, CACHE_NAME), cacheText(c))

/** Streams a file through sha256, a mebibyte at a time, without blocking the event loop. */
export const sha256File: Hash = (path) =>
  Effect.tryPromise({
    try: async (signal) => {
      const h = createHash("sha256")
      // An interrupted verify stops reading: a model can be many gigabytes.
      const stream = fs.createReadStream(path, { highWaterMark: 1 << 20, signal })
      for await (const chunk of stream) h.update(chunk as Buffer) // a stream without an encoding gives Buffers
      return h.digest("hex")
    },
    catch: (e) => FileSystemError.from(path, e)
  }).pipe(Effect.withSpan("install.sha256File"))

/**
 * Checks a file's size and sha256 against the catalog. A file whose identity (size, times, device,
 * inode) matches a previous verification is trusted without rehashing ("cached-identity").
 */
export const verify = (path: string, a: Artifact, dir: string) => verifyWith(path, a, dir)

/** {@link verify} hashing with hash. */
export const verifyWith = Effect.fn("install.verify")(function* (
  path: string,
  a: Artifact,
  dir: string,
  hash: Hash = sha256File
) {
  const id = yield* fileIdentity(path)
  if (id.size !== a.expectedSizeBytes) {
    return yield* new IntegrityError({
      message: `Size mismatch for ${printable(a.filename)}: expected ${a.expectedSizeBytes} bytes, got ${id.size} bytes.`
    })
  }
  const digest = a.sha256.toLowerCase()
  const e = readCache(dir).entries.get(a.filename)
  if (
    e !== undefined &&
    e.authoritativeSha256.toLowerCase() === digest &&
    e.expectedSizeBytes === a.expectedSizeBytes &&
    sameIdentity(e.file, id)
  ) {
    return "cached-identity"
  }
  const actual = yield* hash(path)
  if (actual !== digest) {
    return yield* new IntegrityError({
      message: `Checksum mismatch for ${printable(a.filename)}!\n  Expected: ${printable(digest)}\n  Got:      ${actual}\n  File may be corrupted or tampered with. Delete it and retry.`
    })
  }
  yield* withCacheLock(
    dir,
    Effect.suspend(() => {
      const c = readCache(dir)
      c.entries.set(a.filename, { authoritativeSha256: digest, expectedSizeBytes: a.expectedSizeBytes, file: id })
      return writeCache(dir, c)
    })
  )
  return "sha256"
})

const LOCK_NAME = ".checksums.json.lock.db"
const LOCK_WAIT_MS = 10_000

const busy = (e: unknown) => {
  const text = e instanceof Error ? e.message : String(e)
  const code = typeof e === "object" && e !== null && "code" in e ? String(e.code) : ""
  return code.startsWith("SQLITE_BUSY") || text.includes("SQLITE_BUSY") || text.includes("database is locked")
}

const sqliteFailure = (cause: unknown) =>
  new InstallError({ message: cause instanceof Error ? cause.message : String(cause), cause })

/**
 * Runs effect holding the exclusive SQLite lock the other builds take on `.checksums.json.lock.db`;
 * the kernel releases it if the holder dies.
 */
export const withCacheLock = <A, E, R>(dir: string, effect: Effect.Effect<A, E, R>) => {
  const path = join(dir, LOCK_NAME)
  return Effect.acquireUseRelease(
    Effect.try({
      try: () => {
        const db = new Database(path, { create: true, readwrite: true })
        try {
          db.run("PRAGMA busy_timeout = 0")
        } catch (e) {
          db.close()
          throw e
        }
        try {
          fs.chmodSync(path, 0o600)
        } catch {
          // os.Chmod's error, ignored as Go ignores it
        }
        return db
      },
      catch: sqliteFailure
    }),
    (db) =>
      Effect.gen(function* () {
        const deadline = Date.now() + LOCK_WAIT_MS
        for (;;) {
          const began = yield* Effect.try({
            try: () => {
              db.run("BEGIN EXCLUSIVE")
              return true
            },
            catch: (e) => e
          }).pipe(Effect.catch((e) => (busy(e) ? Effect.succeed(false) : Effect.fail(sqliteFailure(e)))))
          if (began) break
          if (Date.now() > deadline) {
            return yield* new InstallError({
              message: `Timed out waiting for the checksum store lock at ${path}; another LocalBase process is holding it.`
            })
          }
          yield* Effect.sleep(Duration.millis(25))
        }
        return yield* effect.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              try {
                db.run("ROLLBACK")
              } catch {
                // nothing to roll back
              }
            })
          )
        )
      }),
    (db) => Effect.sync(() => db.close())
  ).pipe(Effect.withSpan("install.withCacheLock"))
}
