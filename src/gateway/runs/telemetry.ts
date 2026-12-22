// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The log line of each step in a run's life: ids and outcomes, never content. */
import { Effect } from "effect"
import type { LogLevel } from "effect"
import { milliseconds, round2 } from "../httpx/timing.ts"
import type { Run } from "./run.ts"

const MESSAGES = {
  "run.started": "Run started.",
  "run.completed": "Run completed.",
  "run.failed": "Run failed.",
  "run.cancelled": "Run stopped.",
  "run.interrupted": "Run interrupted.",
  "run.expired": "Run expired.",
  "run.dismissed": "Run dismissed."
} as const

export type RunLogEvent = keyof typeof MESSAGES

/** Logs event with the run as it is when this is called, not as it is when the effect runs. */
export const logRun = (r: Run, event: RunLogEvent): Effect.Effect<void> => {
  const attrs: Record<string, unknown> = {
    event,
    category: "run",
    run_id: r.id,
    target: r.target,
    model_id: r.model,
    owner: r.owner,
    status: r.status
  }
  if (r.requestId !== "") attrs["request_id"] = r.requestId
  if (r.reason !== "") attrs["reason"] = r.reason
  const code = r.error?.["code"]
  if (typeof code === "string" && code !== "") attrs["error_code"] = code
  if (r.endedAt !== undefined) {
    attrs["duration_ms"] = round2(milliseconds(r.endedAt - r.createdAt))
    attrs["output_bytes"] = r.bytes + (r.result?.length ?? 0)
    attrs["events"] = r.eventList.length
  }
  const level: LogLevel.Severity = event === "run.failed" || event === "run.interrupted" ? "Warn" : "Info"
  return Effect.logWithLevel(level)(MESSAGES[event]).pipe(Effect.annotateLogs(attrs))
}

/** Logs event for each run, in order. */
export const logRuns = (runs: ReadonlyArray<Run>, event: RunLogEvent): Effect.Effect<void> =>
  Effect.all(
    runs.map((r) => logRun(r, event)),
    { discard: true }
  )
