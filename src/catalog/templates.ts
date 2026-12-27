// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Pipeline templates: pinned entries that are not offered as models but whose encoders, VAE and
 * runtime profile a discovered checkpoint or LoRA borrows.
 */
import { Result } from "effect"
import flux1Schnell from "../../assets/catalog/former/image/flux1-schnell-q4_0.json" with { type: "json" }
import flux2Klein9b from "../../assets/catalog/former/image/flux2-klein-9b-q4_0.json" with { type: "json" }
import sdxl from "../../assets/catalog/former/image/sdxl-base-1.0.json" with { type: "json" }
import sd15 from "../../assets/catalog/former/image/stable-diffusion-v1-5.json" with { type: "json" }
import type { Catalog } from "./catalog.ts"
import { decodeStrict, type Spec } from "./spec.ts"

const TEMPLATES: ReadonlyArray<unknown> = [flux1Schnell, flux2Klein9b, sdxl, sd15]

/** The template named modelId: the catalog's own entry, else the pinned template. */
export const pipelineTemplate = (cat: Catalog, modelId: string): Spec | undefined => {
  const offered = cat.byId(modelId)
  if (offered !== undefined) return offered
  const raw = TEMPLATES.find((t) => (t as { modelId?: unknown }).modelId === modelId)
  return raw === undefined ? undefined : Result.getOrUndefined(decodeStrict(raw as Record<string, unknown>))
}
