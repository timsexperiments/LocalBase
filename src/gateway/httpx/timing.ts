// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Durations as the gateway reports them. */

/** Milliseconds truncated to whole microseconds. */
export const milliseconds = (ms: number): number => Math.trunc(ms * 1000) / 1000

/** Two decimals, halves away from zero. */
export const round2 = (f: number): number => (Math.sign(f) * Math.round(Math.abs(f) * 100)) / 100

/** A string's length in UTF-16 code units, the unit API length limits are stated in. */
export const utf16Length = (s: string): number => s.length
