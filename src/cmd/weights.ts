// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Effect } from "effect"
import { builtInCatalog } from "../catalog/catalog.ts"
import { inputf } from "../cli/cli.ts"
import { operationScoped } from "../lease/lease.ts"
import { planWeightRemoval, removeWeights } from "../library/removeWeights.ts"
import { open, resolve } from "../root/root.ts"
import type { Cmd } from "./common.ts"
import { readEnv } from "./readenv.ts"

export const modelsRemoveWeightsCommand = (): Cmd => ({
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
        const applied = c.bool("yes")
        if (applied) yield* operationScoped(r.dir, "remove model weights")
        const e = yield* readEnv(r.dir, true)
        if (!e.store) return yield* inputf("No saved configuration.")
        const plan = yield* planWeightRemoval(e, spec)
        const { files, bytes, blockers } = plan
        if (applied) {
          if (blockers.length) return yield* inputf("Cannot remove weights: " + blockers.join(", "))
          yield* removeWeights(plan)
          yield* e.audit.change("models", "remove-weights", "model", id)
        }
        c.info`${applied ? "Removed" : "Preview"}: ${files.length} files, ${bytes} bytes for ${id}.`
        for (const f of files) c.info`${f.path}`
        if (blockers.length) c.info`Blocked: ${blockers.join(", ")}`
        else if (!applied) c.info`Add --yes to remove these files. Catalog entries and settings remain.`
        return { modelId: id, files, bytes, blockers, applied }
      })
    )
})
