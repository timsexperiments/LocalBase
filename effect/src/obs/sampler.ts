// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Lets a few events through each interval and counts the rest, for what anyone can cause without a
 * credential: enough to see it happening, without it writing the log (internal/obs/sampler.go).
 * Times are milliseconds since the epoch.
 */
export class Sampler {
  private start: number | undefined = undefined
  private seen = 0
  /** In this interval. */
  private skipped = 0
  /** From intervals that have ended, until flush says them. */
  private unsaid = 0

  constructor(
    readonly everyMs: number,
    readonly burst: number
  ) {}

  /** Starts a new interval once this one has ended. */
  private roll(now: number): void {
    if (this.start === undefined || now - this.start >= this.everyMs) {
      this.unsaid += this.skipped
      this.start = now
      this.seen = 0
      this.skipped = 0
    }
  }

  /** Whether an event should be written. */
  allow(now: number): boolean {
    this.roll(now)
    if (this.seen < this.burst) {
      this.seen++
      return true
    }
    this.skipped++
    return false
  }

  /** Everything held back and not yet said, the open interval's too, once: for the end. */
  drain(now: number): number {
    this.roll(now)
    const n = this.unsaid + this.skipped
    this.unsaid = 0
    this.skipped = 0
    return n
  }

  /** How many were held back in intervals that have ended, once. */
  flush(now: number): number {
    this.roll(now)
    const n = this.unsaid
    this.unsaid = 0
    return n
  }
}
