// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A run's checkpoint file (internal/gateway/runs/store.go, runs.go's runRecord): the run's public
 * state, its owner and its output, as Go's json.Marshal writes the struct, and read back as
 * json.Unmarshal reads it (a field of the wrong kind fails the whole file).
 */
import { parseRFC3339 } from "../../lease/record.ts"
import { goStruct, marshalGo } from "../../obs/json.ts"
import { outputFrom, type RunOutput, snapshot } from "./output.ts"
import { type RunError, rfc3339Nano } from "./runs.ts"

/** runRecord. Times are ms since the epoch. */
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
  /** The checkpoint's event count; a restored run numbers its snapshot and end after it. */
  events: number
}

/** Go's zero time.Time, 0001-01-01T00:00:00Z. */
export const ZERO_TIME = -62135596800000

const time = (ms: number | undefined): string | null => (ms === undefined ? null : rfc3339Nano(ms))

/** The checkpoint's JSON text: the record's fields in Go's order, the omitempty ones left out when empty. */
export const encodeRecord = (rec: RunRecord, output: RunOutput): string => {
  const out: Record<string, unknown> = { id: rec.id, object: rec.object }
  if (rec.owner !== "") out["owner"] = rec.owner
  out["target"] = rec.target
  out["label"] = rec.label
  out["model"] = rec.model
  out["status"] = rec.status
  if (rec.reason !== "") out["reason"] = rec.reason
  out["error"] = rec.error ?? null
  if (rec.requestId !== "") out["requestId"] = rec.requestId
  out["createdAt"] = time(rec.createdAt)
  out["startedAt"] = time(rec.startedAt)
  out["endedAt"] = time(rec.endedAt)
  out["expiresAt"] = time(rec.expiresAt)
  out["output"] = snapshot(output)
  if (rec.events !== 0) out["events"] = rec.events
  return marshalGo(goStruct(out))
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** A checkpoint read back, or undefined when Go's json.Unmarshal would fail on it. */
export const decodeRecord = (text: string): { readonly record: RunRecord; readonly output: RunOutput } | undefined => {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(v)) return undefined
  let bad = false
  const str = (k: string): string => {
    const x = v[k]
    if (x === undefined || x === null) return ""
    if (typeof x !== "string") bad = true
    return typeof x === "string" ? x : ""
  }
  const at = (k: string): number | undefined => {
    const x = v[k]
    if (x === undefined || x === null) return undefined
    const t = typeof x === "string" ? parseRFC3339(x) : undefined
    if (t === undefined) bad = true
    return t
  }
  const error = v["error"]
  if (error !== undefined && error !== null && !isRecord(error)) bad = true
  const events = v["events"]
  if (events !== undefined && events !== null && !(typeof events === "number" && Number.isInteger(events))) bad = true
  const record: RunRecord = {
    id: str("id"),
    object: str("object"),
    owner: str("owner"),
    target: str("target"),
    label: str("label"),
    model: str("model"),
    status: str("status"),
    reason: str("reason"),
    error: isRecord(error) ? error : undefined,
    requestId: str("requestId"),
    createdAt: at("createdAt") ?? ZERO_TIME,
    startedAt: at("startedAt"),
    endedAt: at("endedAt"),
    expiresAt: at("expiresAt"),
    events: typeof events === "number" ? events : 0
  }
  const output = outputFrom(v["output"])
  if (bad || output === undefined) return undefined
  return { record, output }
}
