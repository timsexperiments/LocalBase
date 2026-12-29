// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Idle-eviction recovery. When a model is refused for memory (not a permanent shortfall), idle
 * runtimes of other modalities are stopped if that would admit it, the host is sampled until it is,
 * and the switch is tried once more. The memory-pressure monitor evicts through here too.
 */
import { Effect } from "effect"
import { AdmissionError } from "../memory/admission.ts"
import type { Controller } from "../memory/controller.ts"
import type { Demand } from "../memory/estimate.ts"
import type { RuntimeFailure } from "./errors.ts"
import { MEMORY_SETTLE_INTERVAL_MS, MEMORY_SETTLE_TIMEOUT_MS } from "./events.ts"
import type { Life } from "./life.ts"

/** A runtime that recovery may stop while it is idle (the LLM manager and each Service). */
export interface IdlePeer {
  runtimeId(): string
  /** Stops a running, idle runtime from taking work and reports whether it did. */
  claimIdle(): boolean
  /** Stops a claimed runtime; its next request starts it again. */
  stopClaimed(): Effect.Effect<void>
  /** Lets the runtime take work again. */
  unclaim(): void
  /** Whether claimIdle would succeed now, without claiming. */
  idle(): boolean
  /** Serving, starting or with work queued. */
  busy(): boolean
  /** Rejects queued work with reason and stops the runtime, active or not. */
  emergencyStop(reason: RuntimeFailure): Effect.Effect<void>
}

/** Whether err is a memory refusal recovery may resolve. */
export const recoverable = (err: unknown): err is AdmissionError => err instanceof AdmissionError && !err.permanent

/** One try at loading a model. */
export interface Attempt {
  /** What it was sized at. */
  readonly demand: Demand
  /** Why it failed, if it did. */
  readonly refused: RuntimeFailure | undefined
  /** The model it replaced came back, after waiting for memory that never came. */
  readonly undone: boolean
}

export class IdleRecovery {
  private readonly peers: Array<IdlePeer> = []
  /** When idle runtimes were last stopped for memory (epoch ms; 0 = never). */
  private lastEviction = 0
  /** Override the settle timeout and interval (tests). */
  settleTimeoutMs = 0
  settleIntervalMs = 0

  constructor(readonly memory: Controller | undefined) {}

  /** Registers a runtime whose idle backend may be stopped. */
  add(p: IdlePeer | undefined): void {
    if (p !== undefined) this.peers.push(p)
  }

  /** Whether any runtime is working for someone. */
  busy(): boolean {
    return this.peers.some((p) => p.busy())
  }

  /** The runtimes other than modality that recovery could stop now. */
  idleIds(modality: string): Array<string> {
    return this.peers.filter((p) => p.runtimeId() !== modality && p.idle()).map((p) => p.runtimeId())
  }

  /**
   * Stops idle peers of modality when that makes demand admissible and waits for the host to show
   * the memory. The runtime's own current model counts as stopped, since the retry stops it. Reports
   * whether a retry should follow.
   */
  recover(life: Life, modality: string, demand: Demand): Effect.Effect<boolean> {
    const self = this
    const memory = this.memory
    if (memory === undefined) return Effect.succeed(false)
    const claims: Array<IdlePeer> = []
    return Effect.gen(function* () {
      const ids = [modality]
      for (const p of [...self.peers]) {
        if (p.runtimeId() === modality || !p.claimIdle()) continue
        claims.push(p)
        ids.push(p.runtimeId())
      }
      if ((yield* Effect.result(memory.checkAdmission(demand, ids)))._tag === "Failure") return false
      for (const p of claims) {
        yield* Effect.logInfo("Stopping an idle runtime to make room.").pipe(
          Effect.annotateLogs({ event: "runtime.idle-evicted", runtime: p.runtimeId(), for_runtime: modality })
        )
        yield* p.stopClaimed()
      }
      if (claims.length > 0) self.markEvicted()
      const timeout = self.settleTimeoutMs > 0 ? self.settleTimeoutMs : MEMORY_SETTLE_TIMEOUT_MS
      const interval = self.settleTimeoutMs > 0 ? self.settleIntervalMs : MEMORY_SETTLE_INTERVAL_MS
      const deadline = Date.now() + timeout
      while (true) {
        if (life.done) return false // the switch was ended: no retry
        const r = yield* Effect.result(memory.checkAdmission(demand, [modality])).pipe(Effect.withTracerEnabled(false))
        if (r._tag === "Success") return true
        if (!recoverable(r.failure) || Date.now() > deadline) return false
        yield* life.sleep(Math.min(interval, deadline - Date.now() + 1))
      }
    }).pipe(Effect.ensuring(Effect.sync(() => claims.forEach((p) => p.unclaim()))))
  }

  /**
   * A load that fitted when it was sized and not when it started is sized again, even when nothing
   * could be stopped for it. After room was made, a retry refused for memory answers the first refusal.
   */
  retryAfterRecovery<R>(
    life: Life,
    modality: string,
    attempt: Effect.Effect<Attempt, never, R>
  ): Effect.Effect<RuntimeFailure | undefined, never, R> {
    const self = this
    return Effect.gen(function* () {
      const { demand, refused: err, undone } = yield* attempt
      if (!recoverable(err) || undone) return err
      const recovered = yield* self.recover(life, modality, demand)
      if (life.done || (!recovered && demand.tight === true)) return err
      const { refused: retryErr } = yield* attempt
      return recovered && recoverable(retryErr) ? err : retryErr
    })
  }

  /** Stops every running, idle runtime and returns how many. */
  evictIdle(): Effect.Effect<number> {
    const self = this
    return Effect.gen(function* () {
      let n = 0
      for (const p of [...self.peers]) {
        yield* Effect.acquireUseRelease(
          Effect.sync(() => p.claimIdle()),
          (claimed) =>
            claimed
              ? Effect.andThen(
                  p.stopClaimed(),
                  Effect.sync(() => n++)
                )
              : Effect.void,
          (claimed) => Effect.sync(() => (claimed ? p.unclaim() : undefined))
        )
      }
      if (n > 0) self.markEvicted()
      return n
    })
  }

  /** Rejects queued work with reason and stops every runtime, all at once. */
  evictAll(reason: RuntimeFailure): Effect.Effect<void> {
    return Effect.forEach([...this.peers], (p) => p.emergencyStop(reason), { concurrency: "unbounded", discard: true })
  }

  markEvicted(): void {
    this.lastEviction = Date.now()
  }

  /** Whether a memory eviction happened within the settle timeout. */
  withinReclaimGrace(): boolean {
    return this.lastEviction !== 0 && Date.now() - this.lastEviction < MEMORY_SETTLE_TIMEOUT_MS
  }
}
