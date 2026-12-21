// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Durations as the gateway reports them (internal/gateway/httpx/timing.go, utf16.go). */

/** Milliseconds, to the microsecond: d in ms, truncated to whole microseconds as Duration.Microseconds is. */
export const milliseconds = (ms: number): number => Math.trunc(ms * 1000) / 1000

/** f rounded to two decimals, halves away from zero (math.Round). */
export const round2 = (f: number): number => {
  const x = f * 100
  // Math.round rounds halves up; math.Round rounds them away from zero.
  return (x < 0 ? -Math.round(-x) : Math.round(x)) / 100
}

/** How long s is in UTF-16 code units, as JavaScript counts a string's length. */
export const utf16Length = (s: string): number => s.length
