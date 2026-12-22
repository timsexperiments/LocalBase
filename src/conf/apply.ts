// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Applying a declarative document to a root: plan it, save it, then restart the managed gateway if it needs that. */
import { Data, Effect, Result } from "effect"
import * as audit from "../audit/audit.ts"
import type { Catalog } from "../catalog/catalog.ts"
import * as lease from "../lease/lease.ts"
import * as root from "../root/root.ts"
import { Manager } from "../service/manager.ts"
import { errorText } from "../shared/errors.ts"
import * as Store from "../store/store.ts"
import { writeConfig } from "./active.ts"
import { defaultConfig, DocumentError, InvalidError, summary, validateModels, validateRow } from "./conf.ts"
import { compose, planChanges } from "./declarative.ts"
import { restartDecision } from "./restart.ts"
import { hasDatabase, readSavedConfig } from "./saved.ts"

const READY_WAIT_MS = 30_000

/**
 * The configuration is saved, and the gateway doesn't run it. If the pending restart couldn't be recorded
 * either, status won't show it, so this has to.
 */
export class ActivationError extends Data.TaggedError("ActivationError")<{
  readonly cause: unknown
  readonly unrecorded?: unknown
}> {
  override get message(): string {
    const failed = `Configuration is saved, but activation failed: ${errorText(this.cause)}.`
    return this.unrecorded === undefined
      ? `${failed} Retry local-base restart, or config apply --restart always --wait.`
      : `${failed} A restart is needed, and that couldn't be recorded either (${errorText(this.unrecorded)}), so local-base status won't show it. Run local-base restart.`
  }
}

const withStore = <A, E>(dir: string, use: (r: root.Root, st: Store.Store) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const r = yield* root.init(dir)
    return yield* Effect.acquireUseRelease(
      Store.open(r.db),
      (st) => use(r, st),
      (st) => Effect.ignore(st.close)
    )
  })

export type RestartPolicy = "auto" | "always" | "never"

export interface ApplyOptions {
  readonly restart: RestartPolicy
  /** Waits for the gateway to be ready. */
  readonly wait: boolean
  /** Told what the audit log couldn't record. */
  readonly warnings: Parameters<typeof audit.make>[1]
}

/** Makes the root's configuration what the document asks for, under the root's lease. */
export const applyDocument = (dir: string, desired: Store.Config, catalog: Catalog, o: ApplyOptions) =>
  Effect.scoped(
    Effect.gen(function* () {
      const held = yield* lease.operationScoped(dir, "service-start")
      const existing = yield* hasDatabase(dir)
      if (existing) {
        yield* root.open(dir)
        yield* withStore(dir, () => Effect.void) // applies pending migrations
      }
      const saved = yield* readSavedConfig(dir, catalog)
      const plan = yield* Effect.fromResult(planChanges(saved.config, desired, saved.pendingRestart, catalog))
      const next = compose(saved.config ?? defaultConfig(dir, 0, catalog), desired)

      const r = new root.Root(dir)
      const manager = yield* Manager.make
      let restart = o.restart === "always"
      if (restart || (plan.restartRequired && o.restart === "auto") || o.wait) {
        const { service } = yield* manager.inspect(r, false)
        restart = yield* Effect.fromResult(
          restartDecision(o.restart, o.wait, plan.restartRequired, service.state, service.managerAvailable)
        )
      }

      let outcome: ReturnType<audit.Log["outcome"]> = {}
      if (plan.changed) {
        const modelIssues = existing ? [] : validateModels(next, catalog, true)
        if (modelIssues.length > 0) return yield* new DocumentError({ message: summary(modelIssues) })
        const rowIssues = validateRow(next)
        if (rowIssues.length > 0) return yield* new InvalidError({ root: dir, issues: rowIssues })
        yield* withStore(dir, (opened, st) => writeConfig(opened, st, next, true))
        const log = audit.make(r, o.warnings)
        yield* log.change("config", "apply", "configuration", "")
        outcome = log.outcome()
      }
      if (restart) yield* withStore(dir, (_, st) => st.markRestartPending(next))
      yield* Effect.gen(function* () {
        if (restart) yield* manager.restartWithin(r, held)
        if (o.wait) yield* manager.waitReady(r, READY_WAIT_MS)
      }).pipe(
        Effect.catch((cause) =>
          Effect.gen(function* () {
            const marked = restart
              ? yield* Effect.result(withStore(dir, (_, st) => st.markRestartPendingUnlessChanged(next)))
              : Result.succeed(undefined)
            return yield* new ActivationError({
              cause,
              unrecorded: Result.isFailure(marked) ? marked.failure : undefined
            })
          })
        )
      )
      return {
        plan: { ...plan, pendingRestart: (yield* readSavedConfig(dir, catalog)).pendingRestart },
        outcome,
        activation: restart
          ? "restarted"
          : plan.restartRequired
            ? "restart-required"
            : plan.changed
              ? "hot"
              : "unchanged",
        readiness: o.wait ? "ready" : "not-checked"
      }
    })
  )
