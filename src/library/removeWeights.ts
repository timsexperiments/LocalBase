// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Removing the files of a built-in model that nothing selects. */
import { Effect } from "effect"
import { lstatSync, realpathSync, unlinkSync } from "node:fs"
import { basename, join } from "node:path"
import type { Catalog } from "../catalog/catalog.ts"
import type { Spec } from "../catalog/spec.ts"
import { ownerStateOf, type Root } from "../root/root.ts"
import { FileSystemError } from "../safefile/safefile.ts"
import type { Config } from "../store/config.ts"

export interface WeightRemoval {
  readonly files: ReadonlyArray<{ readonly path: string; readonly bytes: number }>
  readonly bytes: number
  /** Why the files can't be removed now; empty when they can. */
  readonly blockers: ReadonlyArray<string>
}

/** What removing a built-in model's files would take, and what stands in the way. */
export const planWeightRemoval = (
  m: { readonly root: Root; readonly catalog: Catalog; readonly config: Config },
  builtIn: Spec
) =>
  Effect.gen(function* () {
    const { root, catalog, config } = m
    const { modelId, kind } = builtIn
    const blockers: Array<string> = []
    if (!["missing", "stale"].includes(ownerStateOf(root.dir).state)) blockers.push("stop_gateway")
    if (
      config.selected[kind]?.includes(modelId) ||
      config.active[kind] === modelId ||
      config.defaultLlms?.includes(modelId)
    ) {
      blockers.push("deselect_model")
    }
    const current = catalog.byId(modelId)
    if (
      current?.artifacts.length !== builtIn.artifacts.length ||
      builtIn.artifacts.some((a) => !current.artifacts.some((b) => b.filename === a.filename && b.sha256 === a.sha256))
    ) {
      blockers.push("catalog_override")
    }
    const others = catalog.all().filter((s) => s.kind === kind && s.modelId !== modelId)
    const usedElsewhere = new Set(others.flatMap((s) => s.artifacts.map((a) => a.filename.toLowerCase())))
    const dir = root.modelsDir(kind)
    const files = yield* Effect.try({
      try: () => {
        if (realpathSync(dir) !== dir) throw Error("Refusing redirected model directory.")
        const found = []
        for (const a of builtIn.artifacts) {
          if (basename(a.filename) !== a.filename) throw Error("Expected a single filename.")
          const path = join(dir, a.filename)
          const st = lstatSync(path, { throwIfNoEntry: false })
          if (!st) continue
          if (!st.isFile() || st.nlink !== 1 || st.size !== a.expectedSizeBytes) blockers.push("unexpected_file")
          if (usedElsewhere.has(a.filename.toLowerCase())) blockers.push("shared_file")
          found.push({ path, bytes: st.size })
        }
        return found
      },
      catch: (e) => FileSystemError.from(dir, e)
    })
    return { files, bytes: files.reduce((n, f) => n + f.bytes, 0), blockers } satisfies WeightRemoval
  })

/** Deletes what a plan without blockers lists. */
export const removeWeights = (plan: WeightRemoval) =>
  Effect.forEach(
    plan.files,
    ({ path }) => Effect.try({ try: () => unlinkSync(path), catch: (e) => FileSystemError.from(path, e) }),
    { discard: true }
  )
