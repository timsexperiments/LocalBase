// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Installing catalog models and selecting them, for a process that has a root open but no gateway. */
import { Data, Effect } from "effect"
import type { Catalog } from "../catalog/catalog.ts"
import type { Spec } from "../catalog/spec.ts"
import { canBeDefaultLlm, check, ineligible } from "../conf/conf.ts"
import { byId } from "../install/byid.ts"
import type { Event } from "../install/install.ts"
import type { Root } from "../root/root.ts"
import { cloneConfig, type Config } from "../store/config.ts"
import type { Store } from "../store/handle.ts"

export interface ModelRoot {
  readonly root: Root
  readonly store: Store
  readonly catalog: Catalog
  readonly config: Config
}

/** Downloads and verifies a model this configuration allows, and returns its path. */
export const installModel = (m: ModelRoot, id: string, report: (e: Event) => void, weightBudget?: number) =>
  byId(
    {
      catalog: m.catalog,
      root: m.root,
      store: m.store,
      started: m.config,
      weightBudget,
      ineligible: (s) => ineligible(s, m.config.allowExperimental)
    },
    id,
    report
  )

/** The plan someone previewed no longer matches the root. */
export class PlanChangedError extends Data.TaggedError("PlanChangedError")<{ readonly message: string }> {}

/** The configuration with a model selected for its kind, and made the default when asked. */
const withSelection = (config: Config, spec: Spec, activate: boolean): Config => {
  const next = cloneConfig(config)
  const ids = next.selected[spec.kind] ?? []
  if (!ids.includes(spec.modelId)) next.selected[spec.kind] = [...ids, spec.modelId]
  if (activate) {
    next.active[spec.kind] = spec.modelId
    if (canBeDefaultLlm(spec) && next.defaultLlms) {
      next.defaultLlms = [spec.modelId, ...next.defaultLlms.filter((x) => x !== spec.modelId)]
    }
  }
  return next
}

export interface Provision {
  readonly kind: string
  readonly modelId: string
  /** The default the plan saw, when the model is to replace it; undefined leaves the defaults. */
  readonly replacesDefault: string | null | undefined
  readonly weightBudget: number | undefined
  /** The service is started afterwards, so it must not download other models. */
  readonly startsService: boolean
}

/** Installs a planned model and returns its path, with `select` to save the selection it was planned for. */
export const provisionModel = Effect.fn("library.provisionModel")(function* (
  m: ModelRoot,
  plan: Provision,
  report: (e: Event) => void
) {
  const spec = m.catalog.byId(plan.modelId)
  if (!spec || spec.kind !== plan.kind || !spec.artifacts.length) {
    return yield* new PlanChangedError({ message: "Catalog changed or missing artifacts. Preview again." })
  }
  if (plan.startsService && m.config.installMissingModels) {
    return yield* new PlanChangedError({
      message: "Disable installMissingModels before starting the service with a single-model plan."
    })
  }
  const activate = plan.replacesDefault !== undefined
  const invalid = check(withSelection(m.config, spec, activate), m.catalog)
  if (invalid) return yield* invalid
  const path = yield* installModel(m, plan.modelId, report, plan.weightBudget)
  const selected = Effect.gen(function* () {
    const latest = yield* m.store.loadConfig()
    if (activate && (latest.active[spec.kind] ?? null) !== plan.replacesDefault) {
      return yield* new PlanChangedError({
        message: "Default changed during installation. Files verified. Preview again to select."
      })
    }
    return withSelection(latest, spec, activate)
  })
  return { path, selected }
})
