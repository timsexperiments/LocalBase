// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** How much of a conversation every chat model takes in at once. A change applies on the next load. */
import { Effect, Result } from "effect"
import { DEFAULT_CTX_SIZE } from "../conf/conf.ts"
import { MAX_CONTEXT_TOKENS, MIN_CONTEXT_TOKENS } from "../conf/environment.ts"
import type { Actor } from "../shared/changeLog.ts"
import { refused, Unavailable } from "../shared/refusal.ts"
import type { ModelManagement } from "./management.ts"

/** Fixes the context size, or with null goes back to as much as fits in memory. */
export const setContextSize = Effect.fnUntraced(function* (models: ModelManagement, size: number | null, actor: Actor) {
  if (size !== null && (size < MIN_CONTEXT_TOKENS || size > MAX_CONTEXT_TOKENS)) {
    const range = `from ${MIN_CONTEXT_TOKENS} to ${MAX_CONTEXT_TOKENS} tokens`
    return yield* refused(400, "validation_failed", `The context size must be ${range}.`, "contextSize")
  }
  yield* models
    .updateConfig((c) => {
      c.ctxSize = size ?? DEFAULT_CTX_SIZE
      c.ctxMode = size === null ? "auto" : "explicit"
      return Result.succeed(undefined)
    })
    .pipe(Effect.mapError(() => new Unavailable({ service: "Model management" })))
  const change = { action: "set", targetKind: "context-size", targetId: "" }
  yield* models.opts.changes.changed("context-size", actor, change)
}, Effect.uninterruptible)
