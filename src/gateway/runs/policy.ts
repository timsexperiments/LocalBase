// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The limits and waits one gateway's runs are held to. */
import {
  MAX_RESULT,
  RUN_MAX_DURATION,
  RUN_MAX_HELD,
  RUN_MAX_OUTPUT,
  RUN_PING,
  RUN_RETENTION,
  RUN_STOP_WAIT,
  RUNS_MAX_HELD
} from "./runs.ts"

/** What a gateway may set; 0 or absent is the default. */
export interface PolicyOptions {
  readonly maxHeld?: number | undefined
  readonly maxHeldTotal?: number | undefined
  /** ms */
  readonly maxDuration?: number | undefined
}

/** Times are in ms and sizes in bytes. */
export interface RunPolicy {
  now: () => number
  retention: number
  maxDuration: number
  ping: number
  stopWait: number
  maxOutput: number
  maxResult: number
  maxHeld: number
  maxHeldTotal: number
}

const positiveOr = (value: number | undefined, fallback: number): number =>
  value !== undefined && value > 0 ? value : fallback

export const runPolicy = (o: PolicyOptions): RunPolicy => ({
  now: Date.now,
  retention: RUN_RETENTION,
  maxDuration: positiveOr(o.maxDuration, RUN_MAX_DURATION),
  ping: RUN_PING,
  stopWait: RUN_STOP_WAIT,
  maxOutput: RUN_MAX_OUTPUT,
  maxResult: MAX_RESULT,
  maxHeld: positiveOr(o.maxHeld, RUN_MAX_HELD),
  maxHeldTotal: positiveOr(o.maxHeldTotal, RUNS_MAX_HELD)
})
