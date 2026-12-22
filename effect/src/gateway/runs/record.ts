// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A run's checkpoint file: its public state, owner and output. */
import { isObject } from "../../shared/guards.ts"
import { decodeBody } from "../httpx/json.ts"
import { outputFrom, type RunOutput, snapshot } from "./output.ts"
import { type RunError, stamp } from "./runs.ts"

/** Times are ms since the epoch. */
export interface RunRecord {
  id: string
  object: string
  owner: string
  target: string
  label: string
  model: string
  status: string
  reason: string
  error: RunError | undefined
  requestId: string
  createdAt: number
  startedAt: number | undefined
  endedAt: number | undefined
  expiresAt: number | undefined
  /** A restored run numbers its snapshot and end events after this many. */
  events: number
}

const TEXTS = ["id", "object", "owner", "target", "label", "model", "status", "reason", "requestId"] as const
const TIMES = ["createdAt", "startedAt", "endedAt", "expiresAt"] as const

export const encodeRecord = (record: RunRecord, output: RunOutput): string =>
  JSON.stringify({
    ...Object.fromEntries(TEXTS.map((k) => [k, record[k]])),
    ...Object.fromEntries(TIMES.map((k) => [k, stamp(record[k])])),
    error: record.error ?? null,
    events: record.events,
    output: snapshot(output)
  })

/** A checkpoint read back, or undefined when any field is of the wrong kind. */
export const decodeRecord = (text: string): { readonly record: RunRecord; readonly output: RunOutput } | undefined => {
  const value = decodeBody(text)?.value
  if (!isObject(value)) return undefined
  const output = outputFrom(value["output"])
  const error = value["error"] ?? undefined
  const events = value["events"] ?? 0
  if (output === undefined || (error !== undefined && !isObject(error))) return undefined
  if (typeof events !== "number" || !Number.isInteger(events)) return undefined
  const texts: Partial<Record<(typeof TEXTS)[number], string>> = {}
  for (const key of TEXTS) {
    const field = value[key] ?? ""
    if (typeof field !== "string") return undefined
    texts[key] = field
  }
  const times: Partial<Record<(typeof TIMES)[number], number | undefined>> = {}
  for (const key of TIMES) {
    const field = value[key] ?? undefined
    const time = typeof field === "string" ? Date.parse(field) : undefined
    if (field !== undefined && (time === undefined || Number.isNaN(time))) return undefined
    times[key] = time
  }
  // Every key of both lists was assigned above.
  const record = { ...texts, ...times, createdAt: times.createdAt ?? 0, error, events } as RunRecord
  return { record, output }
}
