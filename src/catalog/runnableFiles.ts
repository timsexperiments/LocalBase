// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The files that stand in for a built-in entry's own when no backend runs those. Installing, sizing and
 * launching all use them, so what `models install` downloads is what the backend loads.
 */
import { Schema } from "effect"
import runnable from "../../assets/models/runnable-files.json" with { type: "json" }
import { ROLE_WEIGHTS, type Variant, VariantSchema } from "../models/model.ts"
import type { Artifact, Spec } from "./spec.ts"

const { models } = Schema.decodeUnknownSync(Schema.Struct({ models: Schema.Record(Schema.String, VariantSchema) }))(
  runnable
)
const variants: ReadonlyMap<string, Variant> = new Map(Object.entries(models))

export const runnableVariant = (s: Spec): Variant | undefined =>
  s.trust === "qualified" ? variants.get(s.modelId) : undefined

export const withRunnableFiles = (s: Spec): Spec => {
  const variant = runnableVariant(s)
  if (variant === undefined) return s
  const artifacts = variant.artifacts.map(({ filename, role, sizeBytes, sha256, source }): Artifact => ({
    sourcePath: source.path,
    filename,
    expectedSizeBytes: sizeBytes,
    sha256,
    role: role === ROLE_WEIGHTS ? "primary" : "supplementary",
    source: { repositoryUrl: `https://huggingface.co/${source.repo}`, revision: source.revision }
  }))
  const bytes = artifacts.reduce((sum, a) => sum + a.expectedSizeBytes, 0)
  return { ...s, artifacts, quant: variant.precision.value, storageGb: Math.round(bytes / 1e7) / 100 }
}
