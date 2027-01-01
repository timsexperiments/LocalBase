// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The runs a gateway keeps, how much memory they hold together, and when each is dropped. */
import { Effect } from "effect"
import type { Checkpoints } from "./checkpoints.ts"
import type { RunPolicy } from "./policy.ts"
import type { Run } from "./run.ts"
import {
  ACTIVE_PER_OWNER,
  CHAT_TARGET,
  memoryFullError,
  RUN_ACTIVE_TOTAL,
  RUN_COMPLETED,
  RUN_INTERRUPTED,
  RUN_RETAINED_PER_OWNER,
  type RunError
} from "./runs.ts"
import { logRun, logRuns } from "./telemetry.ts"

export class RetainedRuns {
  readonly runs = new Map<string, Run>()
  /** What all of them and the uploads that start one hold, in bytes. */
  held = 0
  /** The owner of each upload that has yet to become a run. */
  private readonly uploads: Array<string> = []

  constructor(
    private readonly policy: RunPolicy,
    private readonly checkpoints: Checkpoints
  ) {}

  ownedBy(owner: string): Array<Run> {
    return [...this.runs.values()].filter((r) => r.owner === owner)
  }

  /** How many runs have not finished, whoever owns them. */
  activeCount(): number {
    let n = 0
    for (const r of this.runs.values()) if (!r.terminal()) n++
    return n
  }

  /** Whether owner may start no more runs. */
  overActive(owner: string): boolean {
    const running = this.ownedBy(owner).filter((r) => !r.terminal()).length
    const uploading = this.uploads.filter((o) => o === owner).length
    return running + uploading >= ACTIVE_PER_OWNER || this.activeCount() + this.uploads.length >= RUN_ACTIVE_TOTAL
  }

  /** Reads an upload while it counts as one of owner's runs, holding bytes. */
  reserving<A, E, R>(owner: string, bytes: number, read: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        this.uploads.push(owner)
        this.held += bytes
      }),
      () => read,
      () =>
        Effect.sync(() => {
          this.uploads.splice(this.uploads.indexOf(owner), 1)
          this.held -= bytes
        })
    )
  }

  // --- memory

  fits(bytes: number): boolean {
    return this.held + bytes <= this.policy.maxHeldTotal
  }

  hold(r: Run, bytes: number): void {
    this.held += bytes
    r.held += bytes
  }

  giveBack(r: Run, bytes: number): void {
    this.hold(r, -bytes)
  }

  holdBody(r: Run, bytes: number): void {
    this.held += bytes
    r.body = bytes
  }

  giveBackBody(r: Run): void {
    this.held -= r.body
    r.body = 0
  }

  /** Counts bytes more for a chat run, or counts nothing and says which limit that would pass. */
  charge(r: Run, bytes: number): "output_limit" | "memory_limit" | undefined {
    if (r.held + bytes > this.policy.maxHeld) return "output_limit"
    if (!this.fits(bytes)) return "memory_limit"
    this.hold(r, bytes)
    return undefined
  }

  release(r: Run): void {
    this.giveBack(r, r.held)
    this.giveBackBody(r)
  }

  /** What holds the memory and what to do, for a run stopped by the total limit. */
  memoryFullError(): RunError {
    const runs = [...this.runs.values()].map((r) => ({ terminal: r.terminal(), held: r.held, expiresAt: r.expiresAt }))
    return memoryFullError(runs, this.held, this.policy.maxHeldTotal, this.policy.now())
  }

  // --- dropping

  /** Drops a run: what it holds, and its checkpoint. */
  forget(r: Run): void {
    this.runs.delete(r.id)
    this.release(r)
    this.checkpoints.remove(r.id)
  }

  /**
   * Drops a run its owner deleted. One that takes longer than stopWait to obey its stop is forgotten
   * once more when it ends, because it may hold more by then.
   */
  dismiss(r: Run): Effect.Effect<void> {
    return Effect.suspend(() => {
      r.dismissed = true
      this.forget(r)
      return logRun(r, "run.dismissed")
    })
  }

  /** Drops the owner's oldest finished runs over the retained limit. */
  trim(owner: string): Effect.Effect<void> {
    return Effect.suspend(() => {
      const mine = this.ownedBy(owner)
      const excess = Math.max(0, mine.length - RUN_RETAINED_PER_OWNER)
      const dropped = mine
        .filter((r) => r.terminal())
        .sort((a, b) => a.createdAt - b.createdAt)
        .slice(0, excess)
      for (const r of dropped) this.forget(r)
      return logRuns(dropped, "run.dismissed")
    })
  }

  /** Drops finished runs past their retention, and files as old that couldn't be read. */
  get sweepExpired(): Effect.Effect<void> {
    return Effect.suspend(() => {
      const now = this.policy.now()
      this.checkpoints.sweepUnread(now - this.policy.retention)
      const expired = [...this.runs.values()].filter((r) => r.expired(now))
      for (const r of expired) this.forget(r)
      return logRuns(expired, "run.expired")
    })
  }

  // --- restart

  /** Takes back the runs a previous gateway checkpointed. Expired ones go. */
  get restore(): Effect.Effect<void> {
    const self = this
    return Effect.gen(function* () {
      const now = self.policy.now()
      for (const name of self.checkpoints.names()) {
        const restored = yield* self.checkpoints.restore(name)
        if (restored === undefined) continue
        const { bytes, run } = restored
        if (run.terminal() && (run.expiresAt === undefined || run.expired(now))) {
          self.checkpoints.remove(run.id)
          continue
        }
        self.runs.set(run.id, run)
        self.hold(run, bytes)
        // A media result is never checkpointed, so a completed media run lost it.
        const lostResult = run.target !== CHAT_TARGET && run.status === RUN_COMPLETED
        if (!run.terminal() || lostResult) {
          run.status = RUN_INTERRUPTED
          run.reason = "gateway_restart"
          run.endedAt = now
          run.expiresAt = now + self.policy.retention
          self.checkpoints.save(run)
          yield* logRun(run, "run.interrupted")
        }
      }
      self.checkpoints.sweepUnread(now - self.policy.retention)
      yield* self.checkpoints.warnUnread
    })
  }
}
