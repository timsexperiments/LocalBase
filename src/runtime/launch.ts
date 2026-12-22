// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The gateway's settings as the LLM manager's configuration, and a plan as the routes read it
 * (context per slot for max_tokens, the context length /v1/models reports).
 */
import type { GatewaySettings } from "../conf/GatewayConfig.ts"
import { contextPerSequence, GIB } from "../memory/estimate.ts"
import { type Config, emptyConfig } from "../store/config.ts"
import { darwinArm64, type LLMPlan, planArgs } from "./plan.ts"

export interface LaunchPlan {
  readonly modelId: string
  readonly modelPath: string
  readonly modelBytes: number
  readonly ctx: number
  readonly slots: number
  readonly ctxPerSlot: number
  readonly host: string
  readonly port: number
  readonly args: ReadonlyArray<string>
  /** Readiness budget: 60 s, or 180 s for weights of 10 GiB or more. */
  readonly readyTimeoutMs: number
  /** The full plan: budget, demand, geometry. */
  readonly plan: LLMPlan
}

/** The serve settings as the stored configuration the LLM manager runs with. */
export const settingsConfig = (settings: GatewaySettings): Config => ({
  ...emptyConfig(),
  root: settings.paths.root,
  llmHost: settings.llmHost,
  llmPort: settings.llmPort,
  ctxSize: settings.ctxSize,
  ctxMode: settings.ctxMode,
  parallel: settings.parallel,
  active: { llm: settings.activeLlm },
  selected: { llm: [...settings.selectedLlms] }
})

export const launchPlan = (p: LLMPlan): LaunchPlan => ({
  modelId: p.modelId,
  modelPath: p.modelPath,
  modelBytes: p.artifactBytes,
  ctx: p.ctxSize,
  slots: p.parallel.slots,
  ctxPerSlot: contextPerSequence(p.ctxSize, p.parallel.slots),
  host: p.host,
  port: p.port,
  args: planArgs(p, darwinArm64()),
  readyTimeoutMs: p.artifactBytes >= 10 * GIB ? 180_000 : 60_000,
  plan: p
})
