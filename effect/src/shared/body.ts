// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Data, Effect } from "effect"

export class BodyTooLargeError extends Data.TaggedError("BodyTooLargeError")<{ readonly limit: number }> {
  override get message() {
    return `the response is larger than ${this.limit} bytes`
  }
}

export class BodyReadError extends Data.TaggedError("BodyReadError")<{ readonly cause: unknown }> {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

/** A response body of at most limit bytes. Whatever is left unread is cancelled, on every outcome. */
export const readBounded = (
  res: Response,
  limit: number
): Effect.Effect<Uint8Array, BodyTooLargeError | BodyReadError> =>
  Effect.acquireUseRelease(
    Effect.sync(() => res.body?.getReader()),
    (reader) =>
      Effect.gen(function* () {
        const chunks: Array<Uint8Array> = []
        let size = 0
        while (reader !== undefined) {
          const { done, value } = yield* Effect.tryPromise({
            try: () => reader.read(),
            catch: (cause) => new BodyReadError({ cause })
          })
          if (done) break
          size += value.byteLength
          if (size > limit) return yield* new BodyTooLargeError({ limit })
          chunks.push(value)
        }
        return Buffer.concat(chunks) as Uint8Array
      }),
    (reader) => Effect.promise(async () => reader?.cancel().catch(() => {}))
  )
