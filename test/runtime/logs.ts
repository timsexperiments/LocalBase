// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Captures the log records an effect writes. */
import { expect } from "bun:test"
import { Logger, References } from "effect"
import { Group } from "../../src/obs/handler.ts"

export interface Captured {
  readonly level: string
  readonly message: string
  readonly ann: Readonly<Record<string, unknown>>
  /** The `attributes` group, flattened. */
  readonly attrs: Readonly<Record<string, unknown>>
}

export const capture = () => {
  const records: Array<Captured> = []
  const logger = Logger.make(({ logLevel, message, fiber }) => {
    const ann = { ...fiber.getRef(References.CurrentLogAnnotations) }
    const group = ann["attributes"]
    const attrs = group instanceof Group ? Object.fromEntries(group.attrs) : {}
    const text = Array.isArray(message) ? message.map(String).join(" ") : String(message)
    const record = { level: logLevel, message: text, ann, attrs }
    records.push(record)
    captured.onRecord?.(record)
  })
  const captured = {
    /** Called with each record as it is written. */
    onRecord: undefined as ((record: Captured) => void) | undefined,
    records,
    logger,
    layer: Logger.layer([logger]),
    events: (...names: ReadonlyArray<string>) =>
      records.filter((r) => names.length === 0 || names.includes(String(r.ann["event"]))),
    clear: () => records.splice(0)
  }
  return captured
}

/** The keys of a memory-admission rejection. */
export const DIAGNOSTIC_KEYS = [
  "reason",
  "pool",
  "measured_available_bytes",
  "reserve_bytes",
  "pending_bytes",
  "requested_bytes",
  "effective_available_bytes",
  "sample_captured_at_ms",
  "sample_age_ms",
  "measured_pressure",
  "safety_state",
  "recovery_samples",
  "demand_confidence"
]

/** The refusal's diagnostics and exactly the stage context given. */
export const checkRejected = (e: Captured, reason: string, context: Record<string, unknown>) => {
  expect(e.level).toBe("Warn")
  expect(e.message).toBe("Insufficient memory to start the requested runtime.")
  for (const k of DIAGNOSTIC_KEYS) expect(Object.keys(e.attrs)).toContain(k)
  expect(e.attrs["reason"]).toBe(reason)
  for (const [k, v] of Object.entries(context)) expect(e.attrs[k]).toBe(v)
  expect(Object.keys(e.attrs).length).toBe(DIAGNOSTIC_KEYS.length + Object.keys(context).length)
}
