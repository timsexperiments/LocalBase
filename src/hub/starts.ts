// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Which backend LocalBase would choose for a Hub model, from the architecture the Hub publishes. */
import { Result } from "effect"
import type { Registry } from "../backends/definition.ts"
import { INCOMPATIBLE, plausible } from "../backends/detect.ts"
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
  /** The message is a problem to know of before downloading. */
  readonly warn: boolean
  readonly message: string
}

/** What a person should know before adding a file somebody else published. */
export const TRUST_NOTICE =
  "Model files are opened with your user account, so only add models from publishers you trust."

/** Rates a generated GGUF entry as it will be rated once downloaded; null when the Hub doesn't say enough. */
export const startOf = (
  device: Device,
  spec: JsonObject,
  { architecture, poolingType }: { readonly architecture: string; readonly poolingType?: number | undefined }
): Start | null => {
  if (spec["kind"] !== "llm" || architecture === "") return null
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
  const nameOf = (id: string) => registry.get(id)?.name ?? id
  if (backendId !== "") {
    // llama-server refuses /v1/embeddings without a pooling type.
    const unpooled = decoded.success.llmRuntime?.capability === "embedding-only" && poolingType === undefined
    const chosen = `LocalBase would choose ${nameOf(backendId)} for this model.`
    return {
      backendId,
      tryBackendId: null,
      warn: unpooled,
      message: unpooled
        ? `${chosen} But Hugging Face shows no pooling type in the file, and without one it can't answer embedding requests. Look for another conversion.`
        : chosen
    }
  }
  const here = options.filter((o) => o.rating !== INCOMPATIBLE && installOf(host, o.backendId) !== MISSING)
  const fits = here.find((o) => plausible(o.rating))
  const byHand = fits ?? here[0]
  const lead = "LocalBase won't choose a backend for this model by itself on this computer"
  return {
    backendId: null,
    tryBackendId: byHand?.backendId ?? null,
    warn: true,
    message:
      fits !== undefined
        ? `${lead}, but ${nameOf(fits.backendId)} should run it.`
        : byHand === undefined
          ? `${lead}: none here can run it.`
          : `${lead}: the ${architecture} architecture isn't on its list.`
  }
}
