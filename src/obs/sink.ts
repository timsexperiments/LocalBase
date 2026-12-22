// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The rotating, private JSONL files behind the structured event log: `<logs>/events.jsonl` with
 * archives `events.1.jsonl` .. `events.5.jsonl`, each rotated at 10 MiB, and `audit.jsonl` beside
 * it for `audit.*` events, which a flood of other events can't push out.
 *
 * The writer is synchronous: a line is in the file (or reported missing) when {@link Sink.write}
 * returns, and nothing else in this process runs between a check and the write it guards.
 */
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { FileSystemError, openOwnedRegularSync, UnsafeFileError } from "../safefile/safefile.ts"
import { rfc3339 } from "../shared/time.ts"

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

/** An open file that knows it was closed, so a closed one never writes to a reused fd. */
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

const duration = (totalSeconds: number): string => {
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

/** The outage as one line for a person. */
export const describeOutage = (o: LogOutage, now: Date): string => {
  let line = `the ${o.log} log at ${o.path} (${o.sizeBytes} bytes) can't rotate or be written: ${o.reason}, since ${o.since}`
  const since = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(o.since)
    ? Date.parse(o.since)
    : NaN
  if (!Number.isNaN(since)) line += ` (${duration(Math.round((now.getTime() - since) / 1000))} ago)`
  line += `. ${o.dropped} events lost`
  if ((o.onStderr ?? 0) > 0) {
    line += `, ${o.onStderr} kept only in the service's stderr`
    if (process.platform === "darwin") line += ", of which only the newest 1 MiB survives the next start"
  }
  return line + "."
}

const errnoOf = (e: unknown): string | undefined =>
  typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : undefined

/**
 * What went wrong without the path, which holds a home directory and gets pasted into reports:
 * `EISDIR: illegal operation on a directory, open '/a'` keeps only the words.
 */
export const reason = (err: unknown): string => {
  if (err instanceof UnsafeFileError) return err.problem
  if (err instanceof FileSystemError) return reason(err.cause ?? err.message)
  const message = err instanceof Error ? err.message : String(err)
  const m = /^[A-Z][A-Z0-9_]*: (.*?)(?:, [a-z_]+(?: '.*')?)?$/s.exec(message)
  return m?.[1] ?? message
}

const encoder = new TextEncoder()
const toBytes = (line: Uint8Array | string): Uint8Array => (typeof line === "string" ? encoder.encode(line) : line)

const lstatQuiet = (path: string): fs.Stats | undefined => {
  try {
    return fs.lstatSync(path)
  } catch {
    return undefined
  }
}

/** A rotating, private JSONL file. Fields are public so tests can inject failures. */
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

  /** Throws an UnsafeFileError or the file system's error. */
  static openSync(dir: string, options: { readonly complaints?: Writer } = {}): Sink {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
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
      fs.renameSync(this.path(), rotating)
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
        fs.renameSync(this.archive(i), this.archive(i + 1))
      } catch (e) {
        if (errnoOf(e) !== "ENOENT") {
          this.complain(`local-base: could not keep an old ${this.name} log: ${reason(e)}\n`)
        }
      }
    }
    try {
      fs.renameSync(this.rotatingPath(), this.archive(1))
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
      // keep the size we have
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
