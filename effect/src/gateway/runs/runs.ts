// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Detached runs (DESIGN §21), the parts that are plain data (internal/gateway/runs/runs.go): the
 * targets and limits, a run's statuses, its error as the API gives it, and the words of the memory
 * refusal. The manager that runs them is in `manager.ts`.
 */
import { boundedText } from "../../obs/event.ts"

/** chatTarget: the one target whose output streams and is checkpointed. */
export const CHAT_TARGET = "/v1/chat/completions"

/** Targets: the /v1 routes a run may wrap, with the indicator label. */
export const TARGETS: Readonly<Record<string, string>> = {
  "/v1/chat/completions": "Chat",
  "/v1/images/generations": "Image",
  "/v1/images/edits": "Image edit",
  "/v1/audio/speech": "Speech",
  "/v1/audio/transcriptions": "Transcription",
  "/v1/audio/translations": "Translation",
  "/v1/systemone": "Decision"
}

/** The label of a target, or undefined for a route no run may wrap. */
export const labelOf = (target: string): string | undefined =>
  Object.hasOwn(TARGETS, target) ? TARGETS[target] : undefined

const MINUTE = 60_000

export const ACTIVE_PER_OWNER = 4
export const RUN_ACTIVE_TOTAL = 32
export const RUN_RETAINED_PER_OWNER = 32
/** ms */
export const RUN_MAX_DURATION = 30 * MINUTE
export const RUN_MAX_TOOL_CALLS = 128
export const RUN_MAX_OUTPUT = 8 << 20
/** A media result, in memory only. */
export const MAX_RESULT = 64 << 20
/**
 * What runs may hold in memory, overhead included: one chat run, and all runs together with media
 * results. RUN_MAX_OUTPUT normally ends a chat run first; this catches many tiny chunks, whose
 * overhead it doesn't count.
 */
export const RUN_MAX_HELD = 32 << 20
export const RUNS_MAX_HELD = 256 << 20
/** A retained event beyond its payload. */
export const RUN_EVENT_HELD_FOR = 64
/** A run's request body (the /v1 route applies its own limit). */
export const MAX_BODY = 32 << 20
/** ms */
export const RUN_RETENTION = 30 * MINUTE
export const RUN_PING = 15_000
export const RUN_CHECKPOINT_EVERY = 1000
/** How long a cancel or a DELETE waits for a stopped run to end (ms). */
export const RUN_STOP_WAIT = 10_000

export const RUN_QUEUED = "queued"
export const RUN_IN_PROGRESS = "in_progress"
export const RUN_COMPLETED = "completed"
export const RUN_FAILED = "failed"
export const RUN_CANCELLED = "cancelled"
export const RUN_INTERRUPTED = "interrupted"

export const isTerminal = (status: string): boolean =>
  status === RUN_COMPLETED || status === RUN_FAILED || status === RUN_CANCELLED || status === RUN_INTERRUPTED

/** CodeMemoryFull: the error code of a run stopped by the total limit. The pages show its message. */
export const CODE_MEMORY_FULL = "runs_memory_full"

/** maxListErrorText: bounds each text in a run's error, as other error messages are bounded. */
export const MAX_LIST_ERROR_TEXT = 1024

export type RunError = Record<string, unknown>

/*
 * The fields a run's error keeps in the API, each only as its own kind: what LocalBase's own errors
 * have, so the run list and a run's own read give the same error, and it always fits the schema.
 */
const LIST_ERROR_TEXTS = ["type", "message", "param", "oldestExpiresAt"]
const LIST_ERROR_NUMBERS = ["heldBytes", "limitBytes", "finishedBytes"]

/** noResultError: what a failed run says when nothing better says why. */
export const noResultError = (): RunError => ({
  type: "server_error",
  code: "upstream_error",
  message: "The run ended without a result."
})

/** wholeNumber: v when it is a whole number. */
const wholeNumber = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && Number.isInteger(v) ? v : undefined

/**
 * listError: a run's error as the API gives it, in the run list and in a run's own read alike. Each
 * text is bounded and redacted, and each field is kept only as its own kind. code is a text or a
 * whole number (llama-server's streamed errors carry a number). An error with nothing left to keep
 * says the run ended without a result.
 */
export const listError = (e: RunError | undefined): RunError | undefined => {
  if (e === undefined) return undefined
  const out: RunError = {}
  for (const k of LIST_ERROR_TEXTS) {
    const s = e[k]
    if (typeof s === "string") out[k] = boundedText(s, MAX_LIST_ERROR_TEXT)
  }
  for (const k of LIST_ERROR_NUMBERS) {
    const n = wholeNumber(e[k])
    if (n !== undefined) out[k] = n
  }
  const code = e["code"]
  if (typeof code === "string") out["code"] = boundedText(code, MAX_LIST_ERROR_TEXT)
  else if (wholeNumber(code) !== undefined) out["code"] = code
  return Object.keys(out).length === 0 ? noResultError() : out
}

/** afterTheStop: a wait (ms) in whole minutes, rounded up, so it isn't shorter than it is. */
export const afterTheStop = (ms: number): string => {
  if (ms < MINUTE) return "less than a minute"
  const minutes = Math.ceil(ms / MINUTE)
  const plural = (n: number, unit: string) => (n === 1 ? "1 " + unit : `${n} ${unit}s`)
  if (minutes < 60) return plural(minutes, "minute")
  let out = plural(Math.floor(minutes / 60), "hour")
  if (minutes % 60 !== 0) out += " " + plural(minutes % 60, "minute")
  return out
}

/** mib rounds up, so that a small amount doesn't read as none. */
export const mib = (b: number): number => Math.ceil(b / (1 << 20))

const pad = (n: number, width = 2) => String(n).padStart(width, "0")

/** t.UTC().Format("15:04"). */
export const clock = (ms: number): string => {
  const d = new Date(ms)
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
}

/** t.UTC().Format(time.RFC3339): whole seconds. */
export const rfc3339 = (ms: number): string => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z")

/** t.UTC().Format(time.RFC3339Nano): the fraction without trailing zeros, none when it is zero. */
export const rfc3339Nano = (ms: number): string =>
  new Date(ms).toISOString().replace(/\.(\d+)Z$/, (_, f: string) => {
    const t = f.replace(/0+$/, "")
    return t === "" ? "Z" : "." + t + "Z"
  })

/** stamp: a time, or null. */
export const stamp = (ms: number | undefined): string | null => (ms === undefined ? null : rfc3339Nano(ms))

/** What memoryFullError reads of each run. */
export interface HeldRun {
  readonly terminal: boolean
  readonly held: number
  readonly expiresAt: number | undefined
}

/**
 * memoryFullError: says what holds the memory and what to do, for a run stopped by the total limit.
 * Finished runs keep what they hold until they expire, so that is usually what fills it.
 */
export const memoryFullError = (runs: Iterable<HeldRun>, held: number, limit: number, now: number): RunError => {
  let finished = 0
  let oldest: number | undefined
  for (const r of runs) {
    if (!r.terminal) continue
    finished += r.held
    if (r.expiresAt !== undefined && (oldest === undefined || r.expiresAt < oldest)) oldest = r.expiresAt
  }
  let message = `Results are holding ${mib(held)} MiB of memory, and the limit is ${mib(limit)} MiB, so this was stopped.`
  const out: RunError = {
    type: "server_error",
    code: CODE_MEMORY_FULL,
    heldBytes: held,
    limitBytes: limit,
    finishedBytes: finished
  }
  if (oldest === undefined) {
    message += " Nothing has finished yet, so wait for the running ones and try again."
  } else {
    // The message is read later than it's written, so the wait is said from the stop, not from now.
    message +=
      ` Finished results hold ${mib(finished)} MiB, and the oldest expires ${afterTheStop(oldest - now)}` +
      ` after this was stopped (${clock(oldest)} UTC). Remove finished results, or wait, and try again.` +
      " A batch of pictures frees its memory when the last one is removed."
    out["oldestExpiresAt"] = rfc3339(oldest)
  }
  out["message"] = message
  return out
}
