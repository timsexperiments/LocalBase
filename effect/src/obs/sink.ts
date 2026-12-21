// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The rotating, private JSONL files behind LocalBase's structured event log (internal/obs/jsonl.go):
 * `<logs>/events.jsonl` with archives `events.1.jsonl` .. `events.5.jsonl`, each rotated at 10 MiB,
 * and `audit.jsonl` beside it for `audit.*` events, which a flood of other events can't push out.
 *
 * The writer is synchronous, as Go's is: a line is in the file (or reported missing) when
 * {@link Sink.write} returns, and nothing else of this process runs between a check and the write it
 * guards. Rotation moves the active file through `events.rotating.jsonl`, so a file that can't be
 * moved fails before any archive has moved. A log that can't rotate or be written says so on stderr
 * once per outage, and {@link Sink.outages} reports it for doctor and status.
 */
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { FileSystemError, openOwnedRegularSync, UnsafeFileError } from "../safefile/safefile.ts"

export const ROTATE_BYTES = 10 * 1024 * 1024
export const ARCHIVES = 5
/**
 * What an audit log may do rather than lose events when it can't rotate: go this far past its limit,
 * then put this many bytes of events on stderr, per outage. Past both they are lost, loudly.
 */
export const AUDIT_OVERRUN = 4 * 1024 * 1024

const AUDIT_PREFIX = "audit."

/** Where a sink writes text: process.stderr, or a buffer in a test. */
export interface Writer {
  write(chunk: string | Uint8Array): unknown
}

/** One write: how many bytes went in, and what went wrong. */
export interface WriteResult {
  readonly n: number
  readonly err?: unknown
}

/** An open file that knows it was closed, as Go's *os.File does: a closed one is never a reused fd. */
export class OsFile {
  closed = false
  constructor(readonly fd: number) {}
  stat(): fs.BigIntStats {
    if (this.closed) throw closedError()
    return fs.fstatSync(this.fd, { bigint: true })
  }
  write(data: Uint8Array): WriteResult {
    let n = 0
    try {
      if (this.closed) throw closedError()
      while (n < data.length) n += fs.writeSync(this.fd, data, n)
      return { n }
    } catch (err) {
      return { n, err }
    }
  }
  close(): void {
    if (this.closed) throw closedError()
    this.closed = true
    fs.closeSync(this.fd)
  }
}

const closedError = () => Object.assign(new Error("file already closed"), { code: "EBADF" })

/**
 * A log that can't rotate or can't be written, for doctor and status: its writer is the only one who
 * knows, and the file's directory may be why it can't record that anywhere.
 */
export interface LogOutage {
  log: string
  path: string
  sizeBytes: number
  reason: string
  since: string
  dropped: number
  onStderr?: number
}

/** Go's time.Duration.String for a whole number of seconds. */
const goSeconds = (totalSeconds: number): string => {
  const sign = totalSeconds < 0 ? "-" : ""
  let s = Math.abs(totalSeconds)
  if (s === 0) return "0s"
  const h = Math.floor(s / 3600)
  s -= h * 3600
  const m = Math.floor(s / 60)
  s -= m * 60
  if (h > 0) return `${sign}${h}h${m}m${s}s`
  if (m > 0) return `${sign}${m}m${s}s`
  return `${sign}${s}s`
}

/** Go's time.RFC3339 in UTC: no fraction. */
export const rfc3339 = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, "Z")

/** The outage as one line for a person. */
export const describeOutage = (o: LogOutage, now: Date): string => {
  let line = `the ${o.log} log at ${o.path} (${o.sizeBytes} bytes) can't rotate or be written: ${o.reason}, since ${o.since}`
  const since = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(o.since)
    ? Date.parse(o.since)
    : NaN
  if (!Number.isNaN(since)) line += ` (${goSeconds(Math.round((now.getTime() - since) / 1000))} ago)`
  line += `. ${o.dropped} events lost`
  if ((o.onStderr ?? 0) > 0) {
    line += `, ${o.onStderr} kept only in the service's stderr`
    if (process.platform === "darwin") line += ", of which only the newest 1 MiB survives the next start"
  }
  return line + "."
}

const errnoOf = (e: unknown): string | undefined =>
  typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : undefined

/** Go's syscall.Errno text for the errnos a file operation reports, where libuv's differs or may. */
const ERRNO_TEXT: Record<string, string> = {
  EACCES: "permission denied",
  EPERM: "operation not permitted",
  ENOENT: "no such file or directory",
  EEXIST: "file exists",
  EISDIR: "is a directory",
  ENOTDIR: "not a directory",
  ELOOP: "too many levels of symbolic links",
  ENOSPC: "no space left on device",
  EROFS: "read-only file system",
  EIO: "input/output error",
  EBADF: "bad file descriptor",
  EMFILE: "too many open files",
  ENFILE: "too many open files in system",
  ENAMETOOLONG: "file name too long",
  EFBIG: "file too large",
  EINVAL: "invalid argument",
  EAGAIN: "resource temporarily unavailable",
  EINTR: "interrupted system call",
  ETXTBSY: "text file busy",
  ENOTEMPTY: "directory not empty",
  EMLINK: "too many links",
  ENOMEM: "cannot allocate memory",
  EPIPE: "broken pipe",
  ESPIPE: "illegal seek",
  ENOSYS: "function not implemented",
  ENOTSUP: "operation not supported",
  ...(process.platform === "darwin"
    ? {
        EDQUOT: "disc quota exceeded",
        EXDEV: "cross-device link",
        EBUSY: "resource busy",
        ENXIO: "device not configured",
        ENODEV: "operation not supported by device",
        ESTALE: "stale NFS file handle",
        EOVERFLOW: "value too large to be stored in data type",
        EOPNOTSUPP: "operation not supported on socket"
      }
    : {
        EDQUOT: "disk quota exceeded",
        EXDEV: "invalid cross-device link",
        EBUSY: "device or resource busy",
        ENXIO: "no such device or address",
        ENODEV: "no such device",
        ESTALE: "stale file handle",
        EOVERFLOW: "value too large for defined data type",
        EOPNOTSUPP: "operation not supported"
      })
}

/**
 * What went wrong without the path, which holds a home directory and gets pasted into reports. Node
 * writes `EISDIR: illegal operation on a directory, open '/a'`; this gives Go's text for the errno
 * (`is a directory`), as Go's error does.
 */
export const reason = (err: unknown): string => {
  if (err instanceof UnsafeFileError) return err.problem
  if (err instanceof FileSystemError) return reason(err.cause ?? err.message)
  const code = errnoOf(err)
  if (code !== undefined && ERRNO_TEXT[code] !== undefined) return ERRNO_TEXT[code]
  const message = err instanceof Error ? err.message : String(err)
  const m = /^[A-Z][A-Z0-9_]*: (.*?)(?:, [a-z_]+(?: '.*')?)?$/s.exec(message)
  return m?.[1] ?? message
}

const encoder = new TextEncoder()
const toBytes = (line: Uint8Array | string): Uint8Array => (typeof line === "string" ? encoder.encode(line) : line)

/** os.Lstat, or undefined for anything that fails. */
const lstatQuiet = (path: string): fs.Stats | undefined => {
  try {
    return fs.lstatSync(path)
  } catch {
    return undefined
  }
}

/**
 * os.Rename: Go refuses a directory destination itself, with the source's own error if it has one
 * and EEXIST otherwise (unless both name one file, a case-only rename), before the kernel can say
 * EISDIR or ENOTEMPTY.
 */
export const goRename = (from: string, to: string): void => {
  const dest = lstatQuiet(to)
  if (dest?.isDirectory() === true) {
    const src = fs.lstatSync(from) // its error is the rename's
    if (from === to || src.dev !== dest.dev || src.ino !== dest.ino) {
      throw Object.assign(new Error("EEXIST: file exists, rename"), { code: "EEXIST", syscall: "rename" })
    }
  }
  fs.renameSync(from, to)
}

/**
 * A rotating, private JSONL file. The fields a test reaches into (the file, its size, the write and
 * where complaints go) are public, as they are visible to Go's tests in the same package.
 */
export class Sink {
  lastErr: unknown = undefined
  auditOpenErr: unknown = undefined
  f: OsFile | undefined = undefined
  size = 0
  /** Also writes each line here when set (foreground serve's stderr). */
  mirror: Writer | undefined = undefined
  /** audit.* events too, in a file nothing else writes. Opened when the first one arrives. */
  audit: Sink | undefined = undefined
  write: (data: Uint8Array) => WriteResult = () => ({ n: 0, err: closedError() })
  closed = false
  /** The file ends in part of a line. */
  torn = false
  /** A log that can't be written has only this to say so: stderr, once per outage. */
  complaints: Writer
  outage: LogOutage | undefined = undefined
  /** How far past the limit this log may go; 0 is not at all. */
  overrun: number
  /** Bytes of events put on stderr in this outage. */
  spilled = 0

  constructor(
    readonly dir: string,
    readonly name: string,
    options: { readonly complaints?: Writer; readonly overrun?: number } = {}
  ) {
    this.complaints = options.complaints ?? process.stderr
    this.overrun = options.overrun ?? 0
  }

  /** Go's OpenSink, as a plain call that throws an UnsafeFileError or the file system's error. */
  static openSync(dir: string, options: { readonly complaints?: Writer } = {}): Sink {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    } catch (e) {
      // Go's MkdirAll on something that isn't a directory says ENOTDIR; Node says EEXIST.
      const code = typeof e === "object" && e !== null && "code" in e ? e.code : undefined
      if (code === "EEXIST" && !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
        throw Object.assign(new Error(`ENOTDIR: not a directory, mkdir '${dir}'`), {
          code: "ENOTDIR",
          syscall: "mkdir"
        })
      }
      throw e
    }
    const s = new Sink(dir, "events", options)
    s.open()
    return s
  }

  path(): string {
    return join(this.dir, `${this.name}.jsonl`)
  }

  archive(i: number): string {
    return join(this.dir, `${this.name}.${i}.jsonl`)
  }

  /**
   * The name the active file passes through, so that a file that can't be moved fails before any
   * archive has. Nothing reads it, and the next rotation moves along one a crash left behind.
   */
  rotatingPath(): string {
    return join(this.dir, `${this.name}.rotating.jsonl`)
  }

  private complain(text: string): void {
    this.complaints.write(text)
  }

  open(): void {
    const fd = openOwnedRegularSync(this.path(), fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_WRONLY)
    const f = new OsFile(fd)
    let size: number
    try {
      size = Number(f.stat().size)
    } catch (e) {
      f.close()
      throw e
    }
    this.f = f
    this.size = size
    this.write = (data) => f.write(data)
  }

  private closeQuietly(): void {
    try {
      this.f?.close() // Only ever written to, and each write was checked.
    } catch {
      // already closed
    }
    this.f = undefined
  }

  /**
   * Makes the active file archive 1. A file that can't be moved stays as it was with the archives
   * untouched, and the error tells the caller not to add to it.
   */
  private rotate(): void {
    const rotating = this.rotatingPath()
    // A crash between the renames left one behind: it is the newest archive, so it goes first.
    if (lstatQuiet(rotating)?.isFile() === true) this.pushArchives()
    let moved = true
    try {
      goRename(this.path(), rotating)
    } catch (e) {
      if (errnoOf(e) !== "ENOENT") throw e
      moved = false // Someone removed it: there is nothing to keep.
    }
    this.closeQuietly()
    if (moved) this.pushArchives()
    this.torn = false
    this.open()
  }

  /** Moves the archives along and makes the rotating file archive 1. */
  private pushArchives(): void {
    for (let i = ARCHIVES - 1; i >= 1; i--) {
      try {
        goRename(this.archive(i), this.archive(i + 1))
      } catch (e) {
        if (errnoOf(e) !== "ENOENT") {
          this.complain(`local-base: could not keep an old ${this.name} log: ${reason(e)}\n`)
        }
      }
    }
    try {
      goRename(this.rotatingPath(), this.archive(1))
    } catch (e) {
      this.complain(
        `local-base: could not keep the last ${this.name} log, the next rotation tries again and may replace it: ${reason(e)}\n`
      )
    }
  }

  /**
   * Rotates, unless another process already has: then this file is its archive 1, and rotating again
   * would push that along with almost nothing new.
   */
  private rotateOrFollow(): void {
    let mine: fs.BigIntStats | undefined
    let active: fs.BigIntStats | undefined
    try {
      mine = this.f?.stat()
      active = fs.statSync(this.path(), { bigint: true })
    } catch {
      mine = undefined
    }
    if (mine === undefined || active === undefined || (mine.dev === active.dev && mine.ino === active.ino)) {
      this.rotate()
      return
    }
    this.closeQuietly()
    this.torn = false
    this.open()
  }

  /**
   * Puts one line in the file, and says whether it did and what is wrong: a log allowed an overrun
   * can keep a line and still be unable to rotate.
   */
  private add(input: Uint8Array): { readonly kept: boolean; readonly problem: unknown } {
    let line = input
    if (this.f === undefined) {
      try {
        this.open()
      } catch (e) {
        return { kept: false, problem: e }
      }
    }
    // The command line appends to this file too (its audit events), and may rotate it.
    try {
      const now = Number(this.f?.stat().size ?? 0)
      if (now > this.size) this.size = now
    } catch {
      // as Go: a failed stat changes nothing
    }
    let problem: unknown = undefined
    if (this.size + line.length > ROTATE_BYTES) {
      try {
        this.rotateOrFollow()
      } catch (e) {
        if (this.f === undefined || this.size + line.length > ROTATE_BYTES + this.overrun) {
          return { kept: false, problem: e }
        }
        problem = e
      }
    }
    if (this.torn) {
      const joined = new Uint8Array(line.length + 1)
      joined[0] = 0x0a
      joined.set(line, 1)
      line = joined
    }
    const { n, err: written } = this.write(line)
    this.size += n
    const err = written === undefined && n < line.length ? new Error("short write") : written
    if (err !== undefined) {
      this.torn = this.torn || n > 0
      return { kept: false, problem: err }
    }
    this.torn = false
    return { kept: true, problem }
  }

  /** Writes one line (ending in "\n"). Safe after close: the line then only goes to the mirror. */
  writeLine(input: Uint8Array | string): void {
    const line = toBytes(input)
    if (!this.closed) {
      const { kept, problem } = this.add(line)
      // AuditErr is for whoever just wrote: the line is in this file or it isn't. A rotation that
      // failed while the line still went in isn't that line's failure.
      this.lastErr = kept ? undefined : problem
      this.note(line, kept, problem)
    }
    this.mirror?.write(line)
  }

  /**
   * Says when the log stops being written and when it starts again, not at every line. The main log
   * loses the line. An audit log has already gone past its limit if it could, and puts the line on
   * stderr next, because what someone with authority did must not just disappear.
   */
  private note(line: Uint8Array, kept: boolean, problem: unknown): void {
    if (problem === undefined) {
      if (this.outage !== undefined) {
        this.complain(
          `local-base: the ${this.name} log is being written again, ${this.outage.dropped} events were lost and ${this.outage.onStderr ?? 0} are only on stderr\n`
        )
        this.outage = undefined
        this.spilled = 0
      }
      return
    }
    const cause = reason(problem)
    const first = this.outage === undefined
    const outage = (this.outage ??= {
      log: this.name,
      path: this.path(),
      sizeBytes: 0,
      reason: "",
      since: rfc3339(new Date()),
      dropped: 0
    })
    outage.reason = cause
    if (kept) {
      if (first) {
        this.complain(`local-base: cannot rotate the ${this.name} log, writing past its limit until it can: ${cause}\n`)
      }
    } else if (this.overrun === 0) {
      if (first)
        this.complain(`local-base: cannot write the ${this.name} log, dropping events until it can: ${cause}\n`)
      outage.dropped++
    } else if (this.spilled + line.length <= this.overrun) {
      if ((outage.onStderr ?? 0) === 0) {
        this.complain(`local-base: cannot write the ${this.name} log, its events follow here until it can: ${cause}\n`)
      }
      this.complaints.write(line) // Nowhere left to say it failed.
      this.spilled += line.length
      outage.onStderr = (outage.onStderr ?? 0) + 1
    } else {
      if (outage.dropped === 0) {
        this.complain(
          `local-base: the ${this.name} log still cannot be written and events are now being LOST: ${cause}\n`
        )
      }
      outage.dropped++
    }
  }

  /** The logs that can't rotate or be written right now. */
  outages(): Array<LogOutage> {
    const out = this.current([])
    return this.audit === undefined ? out : this.audit.current(out)
  }

  private current(out: Array<LogOutage>): Array<LogOutage> {
    if (this.outage === undefined) return out
    const o: LogOutage = { ...this.outage, sizeBytes: this.size }
    if ((o.onStderr ?? 0) === 0) delete o.onStderr
    out.push(o)
    return out
  }

  /** Keeps a line in the audit file as well. A file that can't be opened is an outage like any other. */
  writeAudit(line: Uint8Array | string): void {
    this.audit ??= new Sink(this.dir, "audit", { complaints: this.complaints, overrun: AUDIT_OVERRUN })
    this.audit.writeLine(line)
  }

  /**
   * The last failure to put a line in the audit file, for a short-lived writer that has one record
   * to answer for. A failure of the main log alone isn't one: the record was written.
   */
  auditErr(): unknown {
    if (this.auditOpenErr !== undefined || this.audit === undefined) return this.auditOpenErr
    return this.audit.lastErr
  }

  /** Closes the file and the audit file; returns the error closing one of them met. */
  close(): unknown {
    if (this.audit !== undefined) {
      const err = this.audit.close()
      if (err !== undefined) {
        this.closeFile() // The audit file's error is the one to report.
        return err
      }
    }
    return this.closeFile()
  }

  private closeFile(): unknown {
    if (this.closed || this.f === undefined) {
      this.closed = true
      return undefined
    }
    this.closed = true
    try {
      this.f.close()
      return undefined
    } catch (e) {
      return e
    }
  }

  /** Whether an event name goes to the audit file too. */
  static isAudit(eventName: string): boolean {
    return eventName.startsWith(AUDIT_PREFIX)
  }
}

/** Opens `<dir>/events.jsonl`, making dir (0700) if needed. */
export const openSink = Effect.fn("obs.openSink")(function* (dir: string) {
  return yield* Effect.try({
    try: () => Sink.openSync(dir),
    catch: (e) => (e instanceof UnsafeFileError ? e : FileSystemError.from(dir, e))
  })
})
