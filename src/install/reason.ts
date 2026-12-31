// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Why an install failed: the errors it fails with, and the stable reason a UI explains them by. */
import { Cause, Data } from "effect"
import { HTTPStatusError, IntegrityError, TransportError, TruncatedError } from "../acquire/download.ts"
import { CODE_NO_SPACE } from "../acquire/limits.ts"
import { RefusedError } from "../acquire/client.ts"
import { IdleTimeoutError } from "../idle/idle.ts"
import { TextError } from "../cli/printable.ts"
import { FileSystemError } from "../safefile/safefile.ts"
import { isObject } from "../shared/guards.ts"
import { printable } from "../termsafe/termsafe.ts"

export { HTTPStatusError, IntegrityError, TruncatedError }

export const REASON_NETWORK = "network"
export const REASON_TIMEOUT = "timeout"
export const REASON_DISK_FULL = "disk_full"
export const REASON_CHECKSUM_MISMATCH = "checksum_mismatch"
export const REASON_CHECK_FAILED = "check_failed"
export const REASON_GATED = "gated_or_auth_required"
export const REASON_NOT_FOUND = "not_found"
export const REASON_INTERRUPTED = "interrupted"
export const REASON_UNKNOWN = "unknown"

/** The free-space check before downloading failed. */
export class DiskSpaceError extends Data.TaggedError("DiskSpaceError")<{ readonly message: string }> {}

/** A multi-line message the CLI prints as written, keeping its cause classifiable. */
export class MessageError extends Data.TaggedError("MessageError")<{
  readonly message: string
  readonly cause: unknown
}> {
  get err(): TextError {
    return new TextError({ text: this.message })
  }
}

/** A download, or a check before it, that failed. */
export class InstallError extends Data.TaggedError("InstallError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

/** A file on disk that could not be checked, so it is neither trusted nor deleted. The message names no path. */
export class CheckError extends Data.TaggedError("CheckError")<{
  readonly message: string
  readonly cause: unknown
}> {
  /** next is what to do about it. The cause can name paths, so it is only logged. */
  static of(file: string, why: string, next: string, cause: unknown): CheckError {
    return new CheckError({ message: `Could not check ${printable(file)}: ${why}. The file is kept. ${next}`, cause })
  }
}

/** Another process held the record of checked files for too long. */
export class LockTimeoutError extends Data.TaggedError("LockTimeoutError")<{ readonly message: string }> {}

export class InterruptedError extends Data.TaggedError("InterruptedError")<{}> {
  override get message() {
    return "the install was interrupted"
  }
}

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
    if (isObject(cur)) queue.push(cur["cause"], cur["err"], cur["error"])
  }
  return out
}

const errnoOf = (e: unknown): string => (isObject(e) && typeof e["code"] === "string" ? e["code"] : "")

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

const isTimeout = (e: unknown): boolean =>
  e instanceof IdleTimeoutError || (e instanceof Error && e.name === "TimeoutError") || errnoOf(e) === "ETIMEDOUT"

const isNetwork = (e: unknown): boolean =>
  e instanceof TransportError || e instanceof TruncatedError || NETWORK_CODES.has(errnoOf(e))

const isDiskFull = (e: unknown): boolean =>
  e instanceof DiskSpaceError ||
  (e instanceof RefusedError && e.code === CODE_NO_SPACE) ||
  errnoOf(e) === "ENOSPC" ||
  errnoOf(e) === "EDQUOT"

const statusReason = (code: number): string => {
  if (code === 401 || code === 403) return REASON_GATED
  if (code === 404 || code === 410) return REASON_NOT_FOUND
  if (code === 408 || code === 504) return REASON_TIMEOUT
  if (code === 429 || code >= 500) return REASON_NETWORK
  return REASON_UNKNOWN
}

/** Classifies an install error. Anything it does not recognize is unknown; no error has no reason. */
export const reason = (err: unknown): string => {
  if (err === undefined || err === null) return ""
  const all = chain(err)
  if (all.some((e) => e instanceof InterruptedError)) return REASON_INTERRUPTED
  if (all.some((e) => Cause.isTimeoutError(e))) return REASON_TIMEOUT
  // Before what caused it: its message says what to do, also when that is a full disk.
  if (all.some((e) => e instanceof CheckError)) return REASON_CHECK_FAILED
  if (all.some(isDiskFull)) return REASON_DISK_FULL
  const status = all.find((e) => e instanceof HTTPStatusError)
  if (status !== undefined) return statusReason(status.code)
  if (all.some((e) => e instanceof IntegrityError)) return REASON_CHECKSUM_MISMATCH
  // A local file error is this machine's, whatever its errno says.
  if (all.some((e) => e instanceof FileSystemError)) return REASON_UNKNOWN
  if (all.some(isTimeout)) return REASON_TIMEOUT
  if (all.some(isNetwork)) return REASON_NETWORK
  return REASON_UNKNOWN
}

/** What a {@link CheckError} in err's tree says; undefined when there is none. */
export const checkFailure = (err: unknown): string | undefined =>
  chain(err).find((e) => e instanceof CheckError)?.message

/** {@link reason} of an install's whole outcome: an interrupted fiber is {@link REASON_INTERRUPTED}. */
export const reasonOfCause = <E>(cause: Cause.Cause<E>): string => {
  const failure = cause.reasons.find(Cause.isFailReason)
  if (failure !== undefined) return reason(failure.error)
  if (cause.reasons.some(Cause.isInterruptReason)) return REASON_INTERRUPTED
  const defect = cause.reasons.find(Cause.isDieReason)
  return defect !== undefined ? reason(defect.defect) : ""
}
