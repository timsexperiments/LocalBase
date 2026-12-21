// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The LLM runtime as the routes see it: the models a request may name, a lease (a queue slot on a
 * running backend, held until the scope closes) and the plan, all from the LLM manager (llm.ts).
 * Runtime failures become the gateway's error envelopes (httpx RuntimeError).
 */
import { Context, Effect, Layer, Metric, type Scope } from "effect"
import { CatalogService } from "../catalog/service.ts"
import { GatewayConfig } from "../conf/GatewayConfig.ts"
import * as ApiError from "../gateway/httpx/errors.ts"
import * as Metrics from "../obs/Metrics.ts"
import { QueueFullError, QueueTimeoutError, type RuntimeFailure, UnavailableError } from "./errors.ts"
import { runtimeApiError } from "./events.ts"
import { LlamaServer } from "./LlamaServer.ts"
import { type LaunchPlan, launchPlan } from "./launch.ts"
import { LlmManager } from "./LlmManager.ts"

/** The queue as /readyz and the inference span read it. */
export interface AdmissionSnapshot {
  readonly model: string | undefined
  readonly active: number
  readonly slots: number
  readonly waiting: number
  readonly capacity: number
  readonly accepting: boolean
}

export interface InferenceLease {
  readonly backend: { readonly baseUrl: string; readonly modelId: string }
  readonly plan: LaunchPlan
  readonly queueMs: number
  readonly admittedWith: AdmissionSnapshot
}

const rejectedReason = (e: RuntimeFailure): string | undefined =>
  e instanceof QueueFullError
    ? "queue_full"
    : e instanceof QueueTimeoutError
      ? "queue_timeout"
      : e instanceof UnavailableError
        ? "closed"
        : undefined

export class LlmRuntime extends Context.Service<
  LlmRuntime,
  {
    /** The models a request may name: the active LLM plus the selected ones. */
    readonly models: ReadonlyArray<string>
    /** A slot on a running backend for the model, held until the scope closes. */
    readonly lease: (model: string) => Effect.Effect<InferenceLease, ApiError.ApiError, Scope.Scope>
    /** The plan, without starting anything; for /v1/models and max_tokens. */
    readonly plan: (model: string) => Effect.Effect<LaunchPlan, ApiError.ApiError>
    readonly snapshot: Effect.Effect<AdmissionSnapshot>
  }
>()("localbase/runtime/LlmRuntime") {
  static readonly layerNoDeps = Layer.effect(
    LlmRuntime,
    Effect.gen(function* () {
      const config = yield* GatewayConfig
      const m = yield* LlmManager
      const models = [...new Set([config.activeLlm, ...config.selectedLlms])]
      const allowed = new Set(models)

      const snapshotNow = (): AdmissionSnapshot => {
        const s = m.snapshot()
        return {
          model: m.running().modelId || undefined,
          active: s.active,
          slots: s.slots,
          waiting: s.waiting,
          capacity: s.capacity,
          accepting: s.accepting
        }
      }
      const gauges = Effect.suspend(() => {
        const a = m.activity()
        return Effect.all(
          [Metric.update(Metrics.activeRequests, a.inFlight), Metric.update(Metrics.waitingRequests, a.queued)],
          { discard: true }
        )
      })

      const plan = (model: string) =>
        Effect.suspend(() =>
          allowed.has(model)
            ? m.plan(model).pipe(
                Effect.map(launchPlan),
                Effect.tapError((e) =>
                  Effect.logWarning("runtime.plan-failed").pipe(Effect.annotateLogs({ model, error: e.message }))
                ),
                Effect.mapError((e) => runtimeApiError(e, model))
              )
            : Effect.fail(ApiError.modelNotFound(model))
        )

      const lease = Effect.fn("LlmRuntime.lease")(function* (model: string) {
        yield* plan(model) // an unknown model is a 404 before it queues
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const l = yield* restore(m.acquire(model).pipe(Effect.ensuring(gauges))).pipe(
              Effect.tapError((e) => {
                const reason = rejectedReason(e)
                return reason === undefined
                  ? Effect.void
                  : Metric.update(Metric.withAttributes(Metrics.admissionRejected, { reason }), 1)
              }),
              Effect.mapError((e) => runtimeApiError(e, model))
            )
            yield* Effect.addFinalizer(() => Effect.sync(() => l.release()).pipe(Effect.andThen(gauges)))
            yield* Metric.update(Metrics.queueWait, l.waitedMs)
            return {
              backend: { baseUrl: l.baseUrl, modelId: l.modelId },
              plan: launchPlan(l.plan),
              queueMs: l.waitedMs,
              admittedWith: {
                model: l.modelId,
                active: l.active,
                slots: l.slots,
                waiting: l.waiting,
                capacity: m.d.queueCapacity,
                accepting: true
              }
            } satisfies InferenceLease
          })
        )
      })

      return LlmRuntime.of({ models, lease, plan, snapshot: Effect.sync(snapshotNow) })
    })
  )

  /** LlmRuntime plus the services under it that routes also read (LlamaServer, Catalog). */
  static readonly layer = LlmRuntime.layerNoDeps.pipe(
    Layer.provideMerge(LlamaServer.layer),
    Layer.provideMerge(LlmManager.layer),
    Layer.provideMerge(CatalogService.layerGateway)
  )
}
