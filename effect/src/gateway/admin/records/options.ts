// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What the host, computer name, usage, update and voices routes need from the gateway
 * (internal/gateway/admin/records/host.go, Options). Each part is the slice of the real service the
 * routes call, so a test can stand in for it.
 */
import type { Effect } from "effect"
import type { HttpServerRequest, HttpServerResponse } from "effect/http"
import type { ChildProcessSpawner } from "effect/process"
import type { Principal } from "../../../auth/auth.ts"
import type { Catalog } from "../../../catalog/catalog.ts"
import type { Controller } from "../../../memory/controller.ts"
import type { Demand } from "../../../memory/estimate.ts"
import type { AdmissionPreview } from "../../../memory/controller.ts"
import type { Store } from "../../../store/handle.ts"
import type { Checker } from "../../../upgrade/check.ts"
import type { Recorder } from "../../../usage/usage.ts"
import type { Manager } from "../../../video/jobs.ts"
import type { VoiceStore } from "../../../voices/voices.ts"

export type Request = HttpServerRequest.HttpServerRequest
export type Response = HttpServerResponse.HttpServerResponse
export type Spawner = ChildProcessSpawner.ChildProcessSpawner

/** The LLM manager, as these routes use it (runtime.LLM). */
export interface LLMRuntime {
  running(): { readonly modelId: string }
  activity(): { readonly inFlight: number; readonly queued: number }
  /** Fails when the model is neither configured nor imported. */
  resolve(model: string): Effect.Effect<unknown, unknown, Spawner>
  previewAdmission(
    id: string,
    assumeInstalled: boolean
  ): Effect.Effect<{ readonly preview: AdmissionPreview; readonly demand: Demand }, unknown>
}

/** A one-backend service (runtime.Service), as these routes use it. */
export interface ServiceRuntime {
  running(): string
  activity(): { readonly inFlight: number; readonly queued: number }
  previewAdmission(
    id: string,
    assumeInstalled: boolean
  ): Effect.Effect<{ readonly preview: AdmissionPreview; readonly demand: Demand; readonly missing: unknown }, unknown>
}

/** runtime.Set: undefined is a runtime this gateway runs without. */
export interface RuntimeSet {
  readonly llm?: LLMRuntime | undefined
  readonly stt?: ServiceRuntime | undefined
  readonly tts?: ServiceRuntime | undefined
  readonly image?: ServiceRuntime | undefined
  readonly video?: ServiceRuntime | undefined
}

/** Where a principal's usage is counted: kind and id, and whether it is counted at all. */
export interface UsageOwner {
  readonly kind: string
  readonly id: string
  readonly ok: boolean
}

/** What Handler needs from the gateway. The functions that read a value are read when called. */
export interface Options {
  readonly store: Store
  readonly catalog: Pick<Catalog, "byId">
  readonly memory: Pick<Controller, "topology" | "snapshot" | "runtimes" | "pressureState" | "settling">
  /** undefined: usage is not counted here (its routes answer 501). */
  readonly usage?: Recorder | undefined
  /** undefined: no update check (its routes answer 501). */
  readonly updates?: Pick<Checker, "read" | "setEnabled"> | undefined
  readonly videoJobs?: Pick<Manager, "activeJobs"> | undefined
  readonly runtimes: RuntimeSet
  /** undefined: the voice routes are disabled. */
  readonly voices?: Pick<VoiceStore, "list" | "get" | "resolve" | "create" | "rename" | "remove"> | undefined
  /** Who a request is from. */
  readonly caller: Effect.Effect<Principal, never, Request>
  /** Whether the request is this machine's CLI (its instance token matches). */
  readonly localCLI: Effect.Effect<boolean, never, Request>
  /** Who to count a principal's usage under. */
  readonly usagePrincipal: (p: Principal) => UsageOwner
  /** How many detached runs have not finished. */
  readonly activeRuns?: (() => number) | undefined
  /** Answers a path no route has. */
  readonly unmatched: Effect.Effect<Response, never, Request>
  /** The machine's own name (os.Hostname); tests replace it. */
  readonly hostname?: (() => string) | undefined
}
