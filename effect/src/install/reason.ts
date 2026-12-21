// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Why an install failed (internal/install/reason.go): the errors a download and its checks fail
 * with, and the stable reason a UI explains them by (DESIGN §13.6). The error's own sentence stays
 * as it was; the reasons are additive.
 */
import { Cause, Data } from "effect"
import { TextError } from "../cli/printable.ts"
import { FileSystemError } from "../safefile/safefile.ts"

export const REASON_NETWORK = "network"
export const REASON_TIMEOUT = "timeout"
export const REASON_DISK_FULL = "disk_full"
export const REASON_CHECKSUM_MISMATCH = "checksum_mismatch"
export const REASON_GATED = "gated_or_auth_required"
export const REASON_NOT_FOUND = "not_found"
export const REASON_INTERRUPTED = "interrupted"
export const REASON_UNKNOWN = "unknown"

/** A download answered with a non-success status. */
export class HTTPStatusError extends Data.TaggedError("HTTPStatusError")<{
  readonly code: number
  readonly status: string
}> {
  override get message() {
    return `HTTP ${this.code} ${this.status}`
  }
}

/**
 * The bytes are not the ones the catalog pins. `err` gives the CLI the message as one it wrote
 * itself: its line breaks are kept, and any value in it is escaped where it's built.
 */
export class IntegrityError extends Data.TaggedError("IntegrityError")<{ readonly message: string }> {
  get err(): TextError {
    return new TextError({ text: this.message })
  }
}

/** The connection ended before the whole file arrived. */
export class TruncatedError extends Data.TaggedError("TruncatedError")<{ readonly message: string }> {}

/** The free-space check before downloading failed. */
export class DiskSpaceError extends Data.TaggedError("DiskSpaceError")<{ readonly message: string }> {}

/**
 * A chosen sentence that keeps its cause classifiable; `err` gives the CLI the message as one it
 * wrote itself, with its line breaks.
 */
export class MessageError extends Data.TaggedError("MessageError")<{
  readonly message: string
  readonly cause: unknown
}> {
  get err(): TextError {
    return new TextError({ text: this.message })
  }
}

/** A download, or a check before it, that failed in words of its own (Go's fmt.Errorf). */
export class InstallError extends Data.TaggedError("InstallError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

/** The request failed before an answer came: refused, reset, unreachable, blocked (Go's *url.Error). */
export class RequestError extends Data.TaggedError("RequestError")<{ readonly cause: unknown }> {
  override get message() {
    return messageOf(this.cause)
  }
}

/** Reading the answer's body failed part way. */
export class BodyReadError extends Data.TaggedError("BodyReadError")<{ readonly cause: unknown }> {
  override get message() {
    return messageOf(this.cause)
  }
}

/** The install was interrupted (Go's context.Canceled). */
export class InterruptedError extends Data.TaggedError("InterruptedError")<{}> {
  override get message() {
    return "context canceled"
  }
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** Every error in e's tree: itself, then what it wraps through `cause`, `err` and `error`. */
const chain = (e: unknown): Array<unknown> => {
  const out: Array<unknown> = []
  const seen = new Set<unknown>()
  const queue: Array<unknown> = [e]
  while (queue.length > 0 && out.length < 64) {
    const cur = queue.shift()
    if (cur === undefined || cur === null || seen.has(cur)) continue
    seen.add(cur)
    out.push(cur)
    if (typeof cur !== "object") continue
    for (const k of ["cause", "err", "error"] as const) {
      if (k in cur) queue.push((cur as Record<string, unknown>)[k]) // an error's wrapped fields
    }
  }
  return out
}

const errnoOf = (e: unknown): string | undefined =>
  typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : undefined

const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTDOWN",
  "ConnectionRefused",
  "ConnectionClosed",
  "UND_ERR_SOCKET"
])

/** A network timeout, in any of the forms it reaches here (Go's net.Error with Timeout()). */
const isTimeout = (e: unknown): boolean => {
  if (typeof e !== "object" || e === null) return false
  if ("timeout" in e && e.timeout === true) return true
  if (e instanceof Error && e.name === "TimeoutError") return true
  return errnoOf(e) === "ETIMEDOUT"
}

/** Whether e is a failure on the network rather than on this machine. */
const isNetwork = (e: unknown): boolean =>
  e instanceof RequestError ||
  e instanceof BodyReadError ||
  e instanceof TruncatedError ||
  NETWORK_CODES.has(errnoOf(e) ?? "")

/** Classifies an install error. Anything it does not recognize is unknown; no error has no reason. */
export const reason = (err: unknown): string => {
  if (err === undefined || err === null) return ""
  const all = chain(err)
  const any = (p: (e: unknown) => boolean) => all.some(p)
  const first = <T>(p: (e: unknown) => e is T): T | undefined => all.find(p) as T | undefined // narrowed by p
  if (any((e) => e instanceof InterruptedError)) return REASON_INTERRUPTED
  if (any((e) => Cause.isTimeoutError(e))) return REASON_TIMEOUT
  if (any((e) => e instanceof DiskSpaceError || errnoOf(e) === "ENOSPC" || errnoOf(e) === "EDQUOT")) {
    return REASON_DISK_FULL
  }
  const status = first((e): e is HTTPStatusError => e instanceof HTTPStatusError)
  if (status !== undefined) {
    const c = status.code
    if (c === 401 || c === 403) return REASON_GATED
    if (c === 404 || c === 410) return REASON_NOT_FOUND
    if (c === 408 || c === 504) return REASON_TIMEOUT
    if (c === 429 || c >= 500) return REASON_NETWORK
    return REASON_UNKNOWN
  }
  if (any((e) => e instanceof IntegrityError)) return REASON_CHECKSUM_MISMATCH
  // A local file error is this machine's, whatever its errno says.
  if (any((e) => e instanceof FileSystemError)) return REASON_UNKNOWN
  if (any(isTimeout)) return REASON_TIMEOUT
  if (any(isNetwork)) return REASON_NETWORK
  return REASON_UNKNOWN
}

/**
 * {@link reason} of an install's whole outcome: an interrupted fiber is {@link REASON_INTERRUPTED},
 * as a cancelled context is in Go.
 */
export const reasonOfCause = <E>(cause: Cause.Cause<E>): string => {
  const failure = cause.reasons.find(Cause.isFailReason)
  if (failure !== undefined) return reason(failure.error)
  if (cause.reasons.some(Cause.isInterruptReason)) return REASON_INTERRUPTED
  const defect = cause.reasons.find(Cause.isDieReason)
  return defect !== undefined ? reason(defect.defect) : ""
}
