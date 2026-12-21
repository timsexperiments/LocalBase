// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Effect } from "effect"
import { lstatSync, realpathSync, unlinkSync } from "node:fs"
import { basename, join } from "node:path"
import { builtInCatalog } from "../catalog/catalog.ts"
import { inputf } from "../cli/cli.ts"
import { operationScoped } from "../lease/lease.ts"
import { open, resolve, ownerStateOf } from "../root/root.ts"
import type { Cmd } from "./common.ts"
import { readEnv } from "./readenv.ts"
import { fsTry } from "./errors.ts"

export const removeWeights = (): Cmd => ({
  name: "remove-weights",
  summary: "Preview removal of unselected built-in model files",
  usage: "<modelId>",
  minArgs: 1,
  maxArgs: 1,
  options: [{ name: "yes", bool: true, help: "Remove the listed files while the gateway is stopped" }],
  run: (c) =>
    Effect.scoped(
      Effect.gen(function* () {
        const id = c.args[0]!
        const spec = builtInCatalog().byId(id)
        if (!spec) return yield* inputf("Provide a built-in model ID. For imports use models delete.")
        const r = yield* open(yield* resolve(c.global.root))
        const apply = c.bool("yes")
        if (apply) yield* operationScoped(r.dir, "remove model weights")
        const e = yield* readEnv(r.dir, true)
        if (!e.store) return yield* inputf("No saved configuration.")
        const blockers: string[] = []
        if (!["missing", "stale"].includes(ownerStateOf(r.dir).state)) blockers.push("stop_gateway")
        if (
          e.config.selected[spec.kind]?.includes(id) ||
          e.config.active[spec.kind] === id ||
          e.config.defaultLlms?.includes(id)
        )
          blockers.push("deselect_model")
        const current = e.catalog.byId(id)
        if (
          !current ||
          current.artifacts.length !== spec.artifacts.length ||
          spec.artifacts.some((a) => !current.artifacts.some((b) => b.filename === a.filename && b.sha256 === a.sha256))
        )
          blockers.push("catalog_override")
        const dir = r.modelsDir(spec.kind)
        const files = yield* fsTry(() => {
          if (realpathSync(dir) !== dir) throw Error("Refusing redirected model directory.")
          const result = []
          for (const a of spec.artifacts) {
            if (basename(a.filename) !== a.filename) throw Error("Expected a single filename.")
            const path = join(dir, a.filename)
            const st = lstatSync(path, { throwIfNoEntry: false })
            if (!st) continue
            if (!st.isFile() || st.nlink !== 1 || st.size !== a.expectedSizeBytes) blockers.push("unexpected_file")
            if (
              e.catalog
                .all()
                .some(
                  (m) =>
                    m.kind === spec.kind &&
                    m.modelId !== id &&
                    m.artifacts.some((b) => b.filename.toLowerCase() === a.filename.toLowerCase())
                )
            )
              blockers.push("shared_file")
            result.push({ path, bytes: st.size })
          }
          return result
        })
        const bytes = files.reduce((n, f) => n + f.bytes, 0)
        if (apply) {
          if (blockers.length) return yield* inputf("Cannot remove weights: " + blockers.join(", "))
          yield* fsTry(() => {
            for (const f of files) unlinkSync(f.path)
          })
          yield* e.audit.change("models", "remove-weights", "model", id)
        }
        c.info`${apply ? "Removed" : "Preview"}: ${files.length} files, ${bytes} bytes for ${id}.`
        for (const f of files) c.info`${f.path}`
        if (blockers.length) c.info`Blocked: ${blockers.join(", ")}`
        else if (!apply) c.info`Add --yes to remove these files. Catalog entries and settings remain.`
        return { modelId: id, files, bytes, blockers, applied: apply }
      })
    )
})
