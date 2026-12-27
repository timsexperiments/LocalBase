// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Whether LocalBase would start a Hub model by itself, from the architecture the Hub publishes. */
import { Result } from "effect"
import type { Registry } from "../backends/definition.ts"
import { UNKNOWN } from "../backends/detect.ts"
import { type Host, installOf, MISSING } from "../backends/host.ts"
import { recommend } from "../backends/routing.ts"
import { decodeSpec } from "../catalog/spec.ts"
import { fromSpec } from "../models/fromSpec.ts"
import { of, SOURCE_PINNED } from "../models/model.ts"
import type { JsonObject } from "./entry.ts"

/** The backends to choose from, and the computer they would run on. */
export interface Device {
  readonly registry: Registry
  readonly host: Host
}

/** The backend automatic selection would use, null when it would use none, and a sentence saying so. */
export interface Start {
  readonly backendId: string | null
  /** With no backendId: one that could be tried by hand, null when none can run it here. */
  readonly tryBackendId: string | null
  readonly message: string
}

/** What a person should know before adding a file somebody else published. */
export const TRUST_NOTICE =
  "Model files are opened with your user account, so only add models from publishers you trust."

/** Of a repository's GGUF files the Hub describes one, which may be a helper instead of the model. */
const HELPER_ARCHITECTURE_RE = /^(clip|dflash|eagle\d*)$|-assistant$/

/** Rates a generated GGUF entry as it will be rated once downloaded; null when the Hub doesn't say enough. */
export const startOf = (device: Device, spec: JsonObject, architecture: string): Start | null => {
  if (spec["kind"] !== "llm" || architecture === "" || HELPER_ARCHITECTURE_RE.test(architecture)) return null
  const decoded = decodeSpec(JSON.stringify(spec))
  if (Result.isFailure(decoded)) return null
  const model = fromSpec(decoded.success)
  const variants = model.variants.map((v) => ({
    ...v,
    format: of("gguf", SOURCE_PINNED),
    architecture: of(architecture, SOURCE_PINNED)
  }))
  const { registry, host } = device
  const { backendId, options } = recommend(registry, { ...model, variants }, host)
  if (backendId !== "")
    return {
      backendId,
      tryBackendId: null,
      message: `LocalBase would start it with ${registry.get(backendId)?.name ?? backendId}.`
    }
  const byHand = options.find((o) => o.rating === UNKNOWN && installOf(host, o.backendId) !== MISSING)
  const lead = "LocalBase won't start this model automatically on this computer"
  return {
    backendId: null,
    tryBackendId: byHand?.backendId ?? null,
    message:
      byHand === undefined
        ? `${lead}: no backend here can run it.`
        : `${lead}: the ${architecture} architecture isn't on its list.`
  }
}
