// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a gateway is built from. */
import type { Options as ResearchOptions } from "./research.ts"
import type { Effect } from "effect"
import type { Resolver } from "../auth/auth.ts"
import type { Browser } from "../auth/browser.ts"
import type { AuthRequest } from "../auth/web.ts"
import type { Catalog } from "../catalog/catalog.ts"
import type { Library } from "../library/library.ts"
import type { Controller } from "../memory/controller.ts"
import type { GPUMemory } from "../memory/specs.ts"
import type { LogOutage } from "../obs/sink.ts"
import type { Root } from "../root/root.ts"
import type { LLM } from "../runtime/llm.ts"
import type { Service } from "../runtime/service.ts"
import type { Config as StoreConfig } from "../store/config.ts"
import type { Store } from "../store/handle.ts"
import type { Checker } from "../upgrade/check.ts"
import type { Recorder as UsageRecorder } from "../usage/usage.ts"
import type { Manager as VideoManager } from "../video/jobs.ts"
import type { VoiceStore } from "../voices/voices.ts"
import type { LoginPages } from "./browser/local.ts"
import type { Limits } from "./httpx/limits.ts"
import type { Placement } from "../library/placementChange.ts"

export interface Config {
  readonly store: Store
  readonly catalog: Catalog
  /** API credentials (keys and LOCALBASE_API_KEY). */
  readonly resolver: Resolver
  readonly llm: LLM
  /** The media runtimes (undefined: the route is disabled). */
  readonly stt?: Service | undefined
  readonly tts?: Service | undefined
  readonly image?: Service | undefined
  readonly video?: Service | undefined
  readonly videoJobs?: VideoManager | undefined
  readonly noAuth: boolean
  readonly root?: Root | undefined
  readonly memory: Controller
  /** The GPU models are placed on, when it has memory of its own that can be read. */
  readonly gpu?: Effect.Effect<Pick<GPUMemory, "totalBytes"> | undefined> | undefined
  readonly browser?: Browser | undefined
  /** Joins the catalog, imports and backend selections (undefined in tests that need neither). */
  readonly library?: Library | undefined
  /** Stores custom voice profiles (undefined: the routes are disabled). */
  readonly voices?: VoiceStore | undefined
  /** Runs whenever readiness reports ready. */
  readonly onReady?: Effect.Effect<void> | undefined
  /** Whether traces are exported. */
  readonly otel?: boolean | undefined
  /** Bounds what a request can cost (unset values take the defaults). */
  readonly limits?: Partial<Limits> | undefined
  /** Hourly totals (undefined: not recorded, and the route is disabled). */
  readonly usage?: UsageRecorder | undefined
  /** The daily check for a newer version (undefined: the route is disabled). */
  readonly updates?: Checker | undefined
  /** Serves /app and / when set (the web UI's handle). */
  readonly ui?: ((r: AuthRequest, tls: boolean) => Effect.Effect<Response>) | undefined
  /** Renders local sign-in's pages; undefined in tests without a UI. */
  readonly loginPages?: LoginPages | undefined
  /** What a detached chat run, and all of them, may hold in memory (bytes); 0 is the default. */
  readonly runMemoryLimit?: number | undefined
  readonly runsMemoryLimit?: number | undefined
  /** How long a detached run may take (ms); 0 is the default. */
  readonly runMaxDurationMs?: number | undefined
  /** Applies what only this process has to a saved configuration before it is published. */
  readonly overrides?: ((c: StoreConfig) => Effect.Effect<void>) | undefined
  /** Logs that can't rotate or be written, for doctor and status. */
  readonly logOutages?: (() => ReadonlyArray<LogOutage>) | undefined
  /** CPU/GPU placement of models (undefined: no API). */
  readonly placement?: Placement | undefined
  /** Where runs keep their checkpoints ("" in memory only; default <root>/runs). */
  readonly runsDir?: string | undefined
  // Test seams; each undefined or 0 is the default.
  readonly speechBusyForMs?: number | undefined
  readonly unloadWaitMs?: number | undefined
  readonly relayBodyLimit?: number | undefined
  readonly streamIdleLimitMs?: number | undefined
  readonly callBodyLimit?: number | undefined
  readonly research?:
    | Partial<Pick<ResearchOptions, "limits" | "searchGapMs" | "waitMs" | "search" | "read" | "context" | "now">>
    | undefined
  /** The machine's name. */
  readonly hostname?: (() => string) | undefined
}
