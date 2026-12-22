// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The running llama-server as the health route sees it: the LLM manager's current backend.
 */
import { Context, Effect, Layer, Option } from "effect"
import { LlmManager } from "./LlmManager.ts"

export interface Backend {
  readonly modelId: string
  readonly baseUrl: string
  readonly pid: number
}

export class LlamaServer extends Context.Service<
  LlamaServer,
  {
    /** The backend serving now, if any. */
    readonly current: Effect.Effect<Option.Option<Backend>>
  }
>()("localbase/runtime/LlamaServer") {
  static readonly layer = Layer.effect(
    LlamaServer,
    Effect.map(LlmManager, (m) =>
      LlamaServer.of({
        current: Effect.sync(() => {
          const r = m.running()
          const p = r.plan
          if (r.modelId === "" || p === undefined) return Option.none()
          const host = p.host.includes(":") ? `[${p.host}]` : p.host
          return Option.some({ modelId: r.modelId, baseUrl: `http://${host}:${p.port}`, pid: m.runningPid() })
        })
      })
    )
  )
}
