// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The gpu:0 admission pool for discrete NVIDIA placement. */
import { Effect } from "effect"
import { type AdmissionError, admissionError } from "./admission.ts"
import { spawner } from "./process.ts"
import { type GPUMemory, gpuMemoryNowWith, nvidiaPresentWith } from "./specs.ts"

/** Held from admission until the runtime stops. */
export class GPUReservation {
  constructor(private readonly pool: GPUPool) {}

  /** Marks the runtime loaded: its memory now shows in samples. */
  resident(): void {
    this.pool.pending.delete(this)
  }

  release(): void {
    this.resident()
  }
}

export interface GPUPoolOptions {
  readonly reserve: number
  /** Refuses nothing (`--bypass-memory-check`). */
  readonly bypass?: boolean
  /** Every NVIDIA GPU's memory now. */
  readonly sample: () => Effect.Effect<ReadonlyArray<GPUMemory>>
  readonly nvidiaPresent: () => boolean
}

export class GPUPool {
  reserve: number
  private readonly bypass: boolean
  sample: () => Effect.Effect<ReadonlyArray<GPUMemory>>
  private readonly nvidiaPresent: () => boolean
  /** @internal */
  readonly pending = new Map<GPUReservation, number>()

  constructor(options: GPUPoolOptions) {
    this.reserve = options.reserve
    this.bypass = options.bypass === true
    this.sample = options.sample
    this.nvidiaPresent = options.nvidiaPresent
  }

  /** A pool sampling nvidia-smi, with this reserve. */
  static make(reserve: number, bypass: boolean) {
    return Effect.gen(function* () {
      const sp = yield* spawner
      const present = yield* nvidiaPresentWith(sp)
      return new GPUPool({ reserve, bypass, sample: () => gpuMemoryNowWith(sp), nvidiaPresent: () => present })
    })
  }

  private hold(bytes: number): GPUReservation {
    const reservation = new GPUReservation(this)
    this.pending.set(reservation, bytes)
    return reservation
  }

  /** Reserves bytes on GPU 0 for runtime id, or fails with the refusal (pool gpu:0). */
  admit(_id: string, bytes: number): Effect.Effect<GPUReservation, AdmissionError> {
    if (this.bypass) return Effect.sync(() => this.hold(bytes))
    return Effect.flatMap(
      Effect.suspend(() => this.sample()),
      (gpus) => {
        const base = {
          poolId: "gpu:0",
          requestedBytes: bytes,
          reserveBytes: this.reserve,
          confidence: "derived",
          nvidiaPresent: this.nvidiaPresent()
        }
        const g = gpus[0]
        if (g === undefined) return Effect.fail(admissionError({ ...base, reason: "measurement-unavailable" }))
        if (bytes > g.totalBytes - this.reserve) {
          return Effect.fail(
            admissionError({
              ...base,
              reason: "gpu-memory",
              availableBytes: Math.max(0, g.totalBytes - this.reserve),
              permanent: true,
              capacityBytes: g.totalBytes
            })
          )
        }
        let pending = 0
        for (const b of this.pending.values()) pending += b
        if (g.freeBytes - pending - this.reserve < bytes) {
          return Effect.fail(
            admissionError({ ...base, reason: "gpu-memory", availableBytes: g.freeBytes, pendingBytes: pending })
          )
        }
        return Effect.succeed(this.hold(bytes))
      }
    )
  }
}
