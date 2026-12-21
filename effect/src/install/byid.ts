// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Installing one catalog model by id (internal/install/byid.go). */
import { Data, Effect } from "effect"
import type { Catalog } from "../catalog/catalog.ts"
import type { Spec } from "../catalog/spec.ts"
import type { Root } from "../root/root.ts"
import type { Config } from "../store/config.ts"
import type { Store } from "../store/handle.ts"
import { type Event, model } from "./install.ts"

/**
 * What installing a catalog model by id needs. ineligible is the one judgement made elsewhere (the
 * configuration's opt-ins): why a model may not be installed, or "" when it may. It is passed in so
 * that install never imports the configuration.
 */
export interface ByIdDeps {
  readonly weightBudget?: number | undefined
  readonly catalog: Catalog
  readonly root: Root
  readonly store: Store
  /** The configuration this process started with: its hfToken is the fallback. */
  readonly started: Config
  readonly ineligible: (s: Spec) => string
}

/** An unknown id or an ineligible model, refused in its own words before anything is downloaded. */
export class ByIdRefusal extends Data.TaggedError("ByIdRefusal")<{ readonly message: string }> {}

/** A download or verification that failed, as model said: a caller can read reason(error). */
export class InstallFailed extends Data.TaggedError("InstallFailed")<{ readonly error: unknown }> {
  override get message() {
    return this.error instanceof Error ? this.error.message : String(this.error)
  }
}

/**
 * The saved token now, not when this process started: serve installs on demand long after it read
 * its configuration. If the read fails, what it started with is the best left.
 */
export const currentHfToken = (store: Store, started: Config): Effect.Effect<string> =>
  store.loadConfig().pipe(
    Effect.map((saved) => saved.hfToken),
    Effect.orElseSucceed(() => started.hfToken)
  )

/** Checks eligibility and installs one catalog model, returning its path. */
export const byId = Effect.fn("install.byId")(function* (d: ByIdDeps, id: string, report?: (e: Event) => void) {
  const s = d.catalog.byId(id)
  if (s === undefined) return yield* new ByIdRefusal({ message: `Unknown model id: ${id}` })
  const why = d.ineligible(s)
  if (why !== "") return yield* new ByIdRefusal({ message: `${id}: ${why}` })
  const hfToken = yield* currentHfToken(d.store, d.started)
  const allowPrivate = yield* d.store.privateImportsAllowed()
  return yield* model(s, d.root.modelsDir(s.kind), {
    hfToken,
    weightBudget: d.weightBudget,
    allowPrivate,
    ...(report !== undefined ? { report } : {})
  }).pipe(Effect.mapError((error) => new InstallFailed({ error })))
})
