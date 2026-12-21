// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Send one trace from a fresh Bun process configured with an HTTP proxy. */
import { Effect, Result } from "effect"
import { resolveOtel } from "../../src/obs/otelresolve.ts"
import { make } from "../../src/otlp/runtime.ts"
import { withSpan } from "../../src/otlp/trace.ts"

const config = resolveOtel(process.argv[2]!, "", 100, () => undefined)
if (Result.isFailure(config)) throw config.failure

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const runtime = yield* make(config.success, "test")
      if (runtime === undefined) throw new Error("Trace exporter disabled")
      yield* Effect.void.pipe(withSpan("x"), Effect.withTracer(runtime.tracer))
    })
  )
)
