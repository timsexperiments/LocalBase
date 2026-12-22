// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Effect } from "effect"
import { BusyError, NotLoadedError, type RuntimeFailure } from "./errors.ts"

export const UNLOAD_POLL_MS = 20

export interface Drain<B> {
  readonly modelId: string
  /** How long in-flight requests may take to finish; 0 refuses at once if there are any. */
  readonly waitMs: number
  readonly resident: () => (B & { readonly modelId: string }) | undefined
  readonly switching: () => boolean
  readonly inFlight: () => number
  /** Idle recovery or another unload is already stopping the backend. */
  readonly claimed: () => boolean
  readonly refuseQueued: () => void
  /** Stops the backend and returns the reserved bytes it freed. */
  readonly stop: (backend: B) => Effect.Effect<number>
}

/** The explicit unload of a runtime's model. While one drains, requests for that model are refused. */
export class UnloadGate {
  /** The model draining, "" without one. */
  model = ""
  private holders = 0

  constructor(private readonly pump: () => void) {}

  drain<B>(o: Drain<B>): Effect.Effect<number, RuntimeFailure> {
    return Effect.suspend((): Effect.Effect<number, RuntimeFailure> => {
      const b = o.resident()
      const { modelId } = o
      if (b === undefined || b.modelId !== modelId) return Effect.fail(new NotLoadedError())
      const busy = () => new BusyError({ modelId, inFlight: o.inFlight() })
      if (o.switching() || (this.model !== "" && this.model !== modelId) || (o.waitMs <= 0 && o.inFlight() > 0)) {
        return Effect.fail(busy())
      }
      const deadline = Date.now() + o.waitMs
      const stopWhenDrained = Effect.gen(function* () {
        while (true) {
          if (o.resident() !== b) return 0 // stopped meanwhile: memory pressure or a crash
          if (o.inFlight() === 0 && !o.switching() && !o.claimed()) return yield* o.stop(b)
          if (Date.now() > deadline) return yield* busy()
          yield* Effect.sleep(UNLOAD_POLL_MS)
        }
      })
      return Effect.acquireUseRelease(
        Effect.sync(() => {
          this.model = modelId
          this.holders++
          o.refuseQueued()
        }),
        () => stopWhenDrained,
        () =>
          Effect.sync(() => {
            if (--this.holders === 0) this.model = ""
            this.pump()
          })
      )
    })
  }
}
