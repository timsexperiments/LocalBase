// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Effect } from "effect"
import type { Config } from "../store/config.ts"
import { environment, readVariables } from "./environment.ts"

const { gatewayHost, gatewayPort, llmHost, llmPort, sttHost, sttPort, ctxSize } = environment

/** Applies the variables that override a saved setting to the configuration in memory. They are never saved. */
export const applyEnv = Effect.fn("conf.applyEnv")(function* (cfg: Config) {
  const overrides: { readonly [K in keyof Config]?: Config[K] | undefined } = yield* readVariables({
    gatewayHost,
    gatewayPort,
    llmHost,
    llmPort,
    sttHost,
    sttPort,
    ctxSize
  })
  Object.assign(cfg, Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined)))
})
