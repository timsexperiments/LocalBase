// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Removing a model from its page: what it frees and changes, said before it happens. */
import { Effect, Result } from "effect"
import * as CatalogSpec from "../catalog/spec.ts"
import type { Entry } from "../library/library.ts"
import { importBytes, nextDefault, planRemoval } from "../library/remove.ts"
import { modelKind, modelSource } from "../models/model.ts"
import type { UI } from "./core.ts"
import type { HostReading } from "./host.ts"
import { isDefault } from "../store/config.ts"
import { goTo, type Req, type Res } from "./http.ts"
import { num, record } from "./json.ts"

export interface RemovalView {
  readonly ID: string
  readonly Name: string
  readonly Bytes: number
  /** It holds memory now. */
  readonly Loaded: boolean
  /** It is the default of its kind. */
  readonly Default: boolean
  /** The model that takes over as the default, or "". */
  readonly Next: string
  /** The models that keep some of its files. */
  readonly Shared: string
  /** The models that are off and go with it, since these are their files too. */
  readonly AlsoGone: string
  readonly Import: boolean
  /** It was imported from a file on this computer, which stays. */
  readonly LocalFile: boolean
}

/** The models a runtime holds, by the host's reading and the text runtime's own. */
export const heldModels = (u: UI, h: HostReading | undefined): Set<string> => {
  const ids = (h?.memory.localBase.runtimes ?? []).map((rt) => rt.modelId ?? "")
  return new Set([...ids, u.d.llm?.running().modelId ?? ""].filter((id) => id !== ""))
}

/** What removing a catalog model or an import would do; undefined when it can't be told, or has no files here. */
export const removalOf = (u: UI, model: CatalogSpec.Spec | Entry, h: HostReading | undefined) => {
  const { catalog, llm } = u.d
  if (catalog === undefined || llm === undefined) return undefined
  const config = llm.config()
  const held = heldModels(u, h)
  const context = { rootDir: u.rootDir, catalog, config }
  const nameOf = (id: string) => {
    const s = catalog.byId(id)
    return s === undefined ? id : CatalogSpec.name(s)
  }
  const isEntry = "imported" in model
  const id = isEntry ? model.model.id : model.modelId
  const kind = isEntry ? modelKind(model.model) : model.kind
  const Default = isDefault(config, kind, id)
  const next = Default ? nextDefault(context, { kind, modelId: id }) : undefined
  const view = {
    ID: id,
    Loaded: held.has(id),
    Default,
    Next: next === undefined ? "" : CatalogSpec.name(next)
  }
  if (isEntry) {
    const bytes = importBytes(u.rootDir, model)
    if (Result.isFailure(bytes)) return undefined
    const Name = model.model.name === "" ? id : model.model.name
    const LocalFile = modelSource(model.model).kind === "local"
    return {
      ...view,
      Name,
      Bytes: bytes.success,
      Shared: "",
      AlsoGone: "",
      Import: true,
      LocalFile
    } satisfies RemovalView
  }
  const plan = planRemoval({ ...context, held }, model)
  if (Result.isFailure(plan) || plan.success.files.length === 0) return undefined
  return {
    ...view,
    Name: CatalogSpec.name(model),
    Bytes: plan.success.bytes,
    Shared: plan.success.sharedWith.map(nameOf).join(", "),
    AlsoGone: plan.success.alsoGone.map(nameOf).join(", "),
    Import: false,
    LocalFile: false
  } satisfies RemovalView
}

export const removeModel = (u: UI, r: Req, id: string) =>
  u.api(r, "POST", "/_localbase/model-management", { modelId: id, action: "remove" }, record)

/** Removes the model, then opens the Library, which says what that freed. */
export const removePost = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const removed = yield* Effect.result(removeModel(u, r, r.pathValue("id")))
  if (Result.isFailure(removed)) {
    return yield* u.fragment(w, "details", "remove-failure", { Failure: removed.failure.message })
  }
  goTo(w, r, `/app/models?freed=${num(removed.success.freedBytes)}`)
})
