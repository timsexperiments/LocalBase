// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Exports one span to argv[2]. A process of its own, because Bun caches proxy settings for life. */
import { Effect, Result } from "effect"
import { Handler } from "../../src/obs/handler.ts"
import { resolveOtel } from "../../src/obs/otelresolve.ts"
import { Sink } from "../../src/obs/sink.ts"
import { startWith } from "../../src/otlp/runtime.ts"

const config = Result.getOrThrow(resolveOtel(process.argv[2] ?? "", "", 100, () => undefined))
const sink = Sink.openSync(process.argv[3] ?? "")

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const runtime = yield* startWith(config, new Handler(sink))
      if (runtime !== undefined) yield* Effect.void.pipe(Effect.withSpan("probe"), Effect.withTracer(runtime.tracer))
    })
  )
)
sink.close()
