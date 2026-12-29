// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** An imported model as a catalog entry, for what is worked out from an entry and its files. */
import { Result } from "effect"
import { decodeStrict, type Spec } from "../catalog/spec.ts"
import { NAMES_HERE } from "../shared/fileName.ts"
import { type Model, modelKind, importTask, ROLE_PROJECTOR, ROLE_WEIGHTS, type Variant } from "./model.ts"

const RUNTIME_OF: Readonly<Record<string, object>> = {
  embeddings: { llmRuntime: { capability: "embedding-only" } },
  decision: { llmRuntime: { capability: "decision-only" } }
}

/**
 * The entry of one variant. It declares no capabilities: an import has only what its files and its runtime
 * say. undefined for a variant without weights.
 */
export const toSpec = (m: Model, v: Variant): Spec | undefined => {
  // The first of a split set, which holds the header.
  const [first] = v.artifacts.flatMap((a) => (a.role === ROLE_WEIGHTS ? [a.filename] : [])).sort()
  const entry = {
    modelId: m.id,
    kind: modelKind(m),
    displayName: m.name,
    inputModalities: ["text"],
    outputModalities: ["text"],
    ...(RUNTIME_OF[importTask(m)] ?? {}),
    artifacts: v.artifacts.map((a) => ({
      filename: a.filename,
      expectedSizeBytes: a.sizeBytes,
      sha256: a.sha256,
      role: a.filename === first ? "primary" : a.role === ROLE_PROJECTOR ? ROLE_PROJECTOR : "supplementary"
    }))
  }
  const read = decodeStrict(entry, NAMES_HERE)
  return Result.isSuccess(read) ? read.success : undefined
}
