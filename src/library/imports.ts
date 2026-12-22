// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Changing what runs a model, and importing one: the backend chosen for a model on this device, and
 * resolving, starting and cancelling an import. Each change is recorded with who made it, ids only.
 */
import { Effect, Result } from "effect"
import { RefusedError } from "../acquire/client.ts"
import { checkSpace } from "../acquire/limits.ts"
import { CUSTOM_SOURCE_WARNING, type Plan } from "../acquire/plan.ts"
import { type Request, resolve } from "../acquire/resolve.ts"
import { backendChangedEvent } from "../audit/audit.ts"
import { hfToken } from "../hub/settings.ts"
import { withOperation } from "../lease/lease.ts"
import { TASKS } from "../models/model.ts"
import { boundedText } from "../obs/event.ts"
import type { Actor } from "../shared/changeLog.ts"
import { invalid, refused, Unavailable } from "../shared/refusal.ts"
import { ImportRunningError, ImportsBusyError } from "./jobs.ts"
import type { Library } from "./library.ts"

const recordBackend = (actor: Actor, action: string, model: string, backend: string) => {
  const e = backendChangedEvent(actor, action, model, backend)
  return Effect.logInfo(e.message).pipe(Effect.annotateLogs(Object.fromEntries(e.attrs)))
}

const chosen = (backend: string): boolean => backend !== "" && backend !== "auto"

/** Stores a manual choice of backend (and variant) for a model. */
export const chooseBackend = Effect.fn("library.chooseBackend")(function* (
  library: Library,
  model: string,
  backendId: string,
  variantId: string,
  actor: Actor
) {
  const selection = yield* withOperation(
    library.root.dir,
    "update runtime configuration",
    library.setBackend(model, backendId, variantId)
  )
  yield* recordBackend(actor, "set", model, backendId)
  return selection
}, Effect.uninterruptible)

/** Returns a model to automatic selection. */
export const resetBackendChoice = Effect.fn("library.resetBackendChoice")(function* (
  library: Library,
  model: string,
  actor: Actor
) {
  const selection = yield* withOperation(library.root.dir, "update runtime configuration", library.resetBackend(model))
  yield* recordBackend(actor, "reset", model, "")
  return selection
}, Effect.uninterruptible)

/** What a person asks to import; the token and the permissions are read here. */
export type ImportRequest = Omit<Request, "hfToken" | "allowPrivate" | "allowLocal">

const unavailable = () => new Unavailable({ service: "Model management" })

/** Looks the source up without downloading it. */
export const resolveImport = Effect.fn("library.resolveImport")(function* (
  library: Library,
  request: ImportRequest,
  backend: string
) {
  const task = request.task ?? ""
  if (task !== "" && !TASKS.includes(task)) return yield* invalid("Unknown task.")
  if (chosen(backend) && library.registry.get(backend) === undefined) {
    return yield* invalid("That backend is not registered.")
  }
  const saved = yield* Effect.result(library.store.loadConfig())
  const token = yield* hfToken(Result.isSuccess(saved) ? saved.success.hfToken : "")
  const allowPrivate = yield* Effect.orElseSucceed(library.store.privateImportsAllowed(), () => false)
  const allowLocal = yield* Effect.orElseSucceed(library.store.localPathImportsAllowed(), () => false)
  return yield* resolve(library.root.dir, { ...request, hfToken: token, allowPrivate, allowLocal }).pipe(
    Effect.mapError((e) =>
      e instanceof RefusedError
        ? refused(403, e.code, e.message, "source")
        : refused(400, "import_unresolved", boundedText(e.message, 1024))
    )
  )
})

/** Why a resolved plan can't be downloaded as it is, if it can't. */
const admit = (library: Library, plan: Plan, confirmed: boolean) =>
  Effect.gen(function* () {
    if (plan.choices.length > 0) {
      return yield* refused(400, "import_choose_file", "The repository has several weight files; choose one.")
    }
    if (plan.custom && !confirmed) return yield* refused(400, "custom_source_unconfirmed", CUSTOM_SOURCE_WARNING)
    if (plan.task === "") return yield* refused(400, "import_task_required", "Choose what the model does.")
    if (Result.isSuccess(yield* Effect.result(library.get(plan.id)))) {
      return yield* refused(
        409,
        "catalog_conflict",
        `A model with id ${plan.id} already exists. Check the source again with another model id.`
      )
    }
    yield* checkSpace(library.root.dir, plan).pipe(
      Effect.mapError((e) => (e instanceof RefusedError ? refused(507, e.code, e.message) : unavailable()))
    )
  })

/** Resolves the source again and starts downloading it in the background. */
export const startImport = Effect.fn("library.startImport")(function* (
  library: Library,
  request: ImportRequest,
  backend: string,
  actor: Actor
) {
  const plan = yield* resolveImport(library, request, backend)
  yield* admit(library, plan, request.confirmed === true)
  const job = yield* library.startImport(plan, backend).pipe(
    Effect.mapError((e) => {
      if (e instanceof ImportsBusyError) return refused(429, "import_busy", e.message)
      return e instanceof ImportRunningError ? refused(409, "import_running", e.message) : unavailable()
    })
  )
  yield* library.changes.changed("imports", actor, { action: "start", targetKind: "import-job", targetId: job })
  if (chosen(backend)) yield* recordBackend(actor, "import", plan.id, backend)
  return { job, plan }
}, Effect.uninterruptible)

/** Stops a running import; its job says when it has. */
export const cancelImport = Effect.fn("library.cancelImport")(function* (library: Library, job: string, actor: Actor) {
  if (!library.cancelImport(job)) return yield* refused(404, "import_not_found", "No import with that id.", "job")
  yield* library.changes.changed("imports", actor, { action: "cancel", targetKind: "import-job", targetId: job })
}, Effect.uninterruptible)
