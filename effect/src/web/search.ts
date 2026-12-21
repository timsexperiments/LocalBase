// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Search in Studio (search.go, DESIGN §35). The page reads a person's text into vectors through
 * /app/api/v1/embeddings and ranks it in the browser (search.js), so the server keeps nothing and
 * there's no route of its own here. This only says which models the page may offer.
 */
import { Effect, Result } from "effect"
import * as CatalogSpec from "../catalog/spec.ts"
import { complete } from "../models/inspect.ts"
import { hasTask } from "../models/model.ts"
import type { UI } from "./core.ts"
import { type LabModel, labModels } from "./lab.ts"
import { installedOnly } from "./studio.ts"

/**
 * searchModels are what Search can read text with (§35.1): selected catalog models that make
 * embeddings and are installed, then imported models whose task is embeddings and whose files are
 * all there. The API answers only for those, so nothing else is offered.
 */
export const searchModels = (u: UI) =>
  Effect.gen(function* () {
    const out: Array<LabModel> = installedOnly(u, labModels(u, "llm")).filter((m) => {
      const s = u.d.catalog?.byId(m.ID)
      return s !== undefined && CatalogSpec.isEmbedding(s)
    })
    const l = u.d.library
    if (l === undefined) return out
    const entries = yield* Effect.result(l.entries())
    if (Result.isFailure(entries)) return out
    for (const e of entries.success) {
      if (!e.imported || !hasTask(e.model, "embeddings")) continue
      if (![...l.inspect(e).values()].some(complete)) continue
      out.push({
        ID: e.model.id,
        Name: e.model.name !== "" ? e.model.name : e.model.id,
        Active: false,
        EnglishOnly: false,
        Edits: false
      })
    }
    return out
  })
