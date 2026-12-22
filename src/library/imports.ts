// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Changing what runs a model, and importing one: the backend chosen for a model on this device, and
 * resolving, starting and cancelling an import. Each change is recorded with who made it, ids only.
 */
import { Data, Effect, Option, Result } from "effect"
import { RefusedError } from "../acquire/client.ts"
import { checkSpace } from "../acquire/limits.ts"
import { CUSTOM_SOURCE_WARNING, type Plan } from "../acquire/plan.ts"
import { type Request, resolve } from "../acquire/resolve.ts"
import { backendChangedEvent } from "../audit/audit.ts"
import { assess } from "../backends/detect.ts"
import { installLabel, installOf } from "../backends/host.ts"
import { recommend } from "../backends/routing.ts"
import { hfToken } from "../hub/settings.ts"
import { withOperation } from "../lease/lease.ts"
import type { Inspection } from "../models/inspect.ts"
import { parseDefinition, TASKS, validate as validateModel } from "../models/model.ts"
import { boundedText } from "../obs/event.ts"
import type { Actor } from "../shared/changeLog.ts"
import { invalid, refused, Unavailable } from "../shared/refusal.ts"
import { quoted } from "../termsafe/termsafe.ts"
import { ImportRunningError, ImportsBusyError } from "./jobs.ts"
import type { Entry, Library } from "./library.ts"

const recordBackend = (actor: Actor, action: string, model: string, backend: string) => {
  const e = backendChangedEvent(actor, action, model, backend)
  return Effect.logInfo(e.message).pipe(Effect.annotateLogs(Object.fromEntries(e.attrs)))
}

const chosen = (backend: string): boolean => backend !== "" && backend !== "auto"

/** A manual choice of backend and variant ("" for any); undefined for automatic selection. */
export type BackendChoice = { readonly backendId: string; readonly variantId: string } | undefined

/** Stores the choice of what runs a model on this device, and returns the selection it makes. */
export const changeBackend = (library: Library, model: string, choice: BackendChoice) =>
  withOperation(
    library.root.dir,
    "update runtime configuration",
    Effect.suspend(() =>
      choice === undefined ? library.resetBackend(model) : library.setBackend(model, choice.backendId, choice.variantId)
    )
  )

/** changeBackend for the admin API, recorded with who asked. */
export const chooseBackend = Effect.fn("library.chooseBackend")(function* (
  library: Library,
  model: string,
  choice: BackendChoice,
  actor: Actor
) {
  const selection = yield* changeBackend(library, model, choice)
  yield* recordBackend(actor, choice === undefined ? "reset" : "set", model, choice?.backendId ?? "")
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

/** A definition that can't be added, or a model that isn't an import. */
export class ImportedModelError extends Data.TaggedError("ImportedModelError")<{ readonly message: string }> {}

/**
 * Adds a model definition exported elsewhere. Only the definition travels: its files are downloaded
 * separately, and its backend is chosen automatically on this device.
 */
export const addExportedDefinition = (library: Library, definition: Uint8Array) =>
  Effect.gen(function* () {
    const parsed = parseDefinition(definition)
    if ("error" in parsed) {
      return yield* new ImportedModelError({ message: `not a model definition: ${parsed.error}` })
    }
    const problem = validateModel(parsed.model)
    if (problem !== undefined) {
      return yield* new ImportedModelError({ message: `invalid model definition: ${problem}` })
    }
    const { id } = parsed.model
    if (Result.isSuccess(yield* Effect.result(library.get(id)))) {
      return yield* new ImportedModelError({ message: `a model with id ${id} already exists here` })
    }
    const model = yield* library.addDefinition(parsed.model)
    return { model, selection: yield* library.selection(yield* library.get(id)) }
  })

/** The imported model with this id. */
export const importedModel = (library: Library, id: string) =>
  library.get(id).pipe(
    Effect.option,
    Effect.flatMap((found) =>
      Option.isSome(found) && found.value.imported
        ? Effect.succeed(found.value)
        : Effect.fail(
            new ImportedModelError({
              message: `${quoted(id)} is not an imported model (catalog models are removed with their files from the models directory)`
            })
          )
    )
  )

/** Deletes an imported model, the choices made for it, and its files. */
export const deleteImport = (library: Library, model: Entry) =>
  withOperation(library.root.dir, "uninstall model", library.deleteImported(model))

/** A model's files as read, and every variant rated against every backend on this device. */
export const rateBackends = (library: Library, { model }: Entry, inspections: ReadonlyMap<string, Inspection>) => {
  const host = library.host()
  return {
    host,
    recommendation: recommend(library.registry, model, host, inspections),
    findings: model.variants.flatMap((v) => {
      const read = inspections.get(v.id)
      return read === undefined
        ? []
        : library.registry.all().map((d) => assess(model, read.variant, d, host, read.missing))
    })
  }
}

/** The registered backends and their state on this device, as the API and the command line list them. */
export const describeBackends = (library: Library) => {
  const host = library.host()
  const skipped = library.registry.skipped()
  return {
    backends: library.registry.all().map((d) => ({
      id: d.id,
      name: d.name,
      engine: d.engine,
      builtIn: d.builtIn,
      install: installOf(host, d.id),
      installLabel: installLabel(host, d.id),
      automatic: d.automatic === undefined || d.automatic,
      tasks: d.tasks,
      adapter: d.adapter,
      notes: d.notes
    })),
    skipped: skipped.length === 0 ? null : skipped,
    host
  }
}
