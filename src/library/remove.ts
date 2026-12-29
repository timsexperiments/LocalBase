// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Removing a model a person no longer wants: it leaves memory, stops being offered, and its files are
 * deleted. Only files LocalBase keeps under its own root are ever deleted.
 */
import { Effect, Result } from "effect"
import * as fs from "node:fs"
import { join, relative, sep } from "node:path"
import { importedDir } from "../acquire/plan.ts"
import type { Catalog } from "../catalog/catalog.ts"
import type { Spec } from "../catalog/spec.ts"
import { canBeDefaultLlm, ineligible } from "../conf/conf.ts"
import { OperationBusyError, withOperation } from "../lease/lease.ts"
import { modelKind, validId } from "../models/model.ts"
import { NAMES_HERE } from "../shared/fileName.ts"
import { BusyError, NotLoadedError } from "../runtime/errors.ts"
import type { Actor } from "../shared/changeLog.ts"
import { type Refused, refused, Unavailable } from "../shared/refusal.ts"
import type { Config } from "../store/config.ts"
import { artifactPaths, asFailure, type Checked, factsOf, ManagementFailure, safeFile } from "./files.ts"
import { type Entry, type Library, NotFoundError } from "./library.ts"
import type { ModelManagement } from "./management.ts"
import { loadedRuntime } from "./unload.ts"

export interface RemovalContext {
  readonly rootDir: string
  readonly catalog: Catalog
  readonly config: Config
  /** The models a runtime holds. */
  readonly held: ReadonlySet<string>
}

export interface Removal {
  readonly files: ReadonlyArray<{ readonly path: string; readonly bytes: number }>
  /** What deleting them frees. */
  readonly bytes: number
  /** The models that keep some of its files. */
  readonly sharedWith: ReadonlyArray<string>
  /** Models that are installed but off, whose files are these too: they go with it. */
  readonly alsoGone: ReadonlyArray<string>
}

/** The files as a file system that ignores case tells them apart. */
const pathKey = (path: string): string => path.toLowerCase()

/**
 * The files removing spec deletes, unfinished downloads included. A file another model uses stays: one
 * that is loaded, chosen and complete, or has files of its own here. When spec isn't whole itself, any complete
 * model keeps its files: a style lists its base model's files, and discarding its download isn't about those.
 */
export const planRemoval = (c: RemovalContext, spec: Spec): Checked<Removal> => {
  const own = artifactPaths(c.rootDir, spec)
  const ownKeys = new Set(own.map(pathKey))
  const here = (path: string) =>
    [path, path + ".partial"].some((p) => {
      const info = safeFile(c.rootDir, p)
      return Result.isFailure(info) || info.success !== undefined
    })
  const ownFacts = factsOf(c.rootDir, spec)
  const whole = Result.isSuccess(ownFacts) && ownFacts.success.installed
  const kept = new Set<string>()
  const sharedWith: Array<string> = []
  const off: Array<{ readonly id: string; readonly shared: ReadonlyArray<string> }> = []
  for (const other of c.catalog.all()) {
    if (other.modelId === spec.modelId) continue
    const paths = artifactPaths(c.rootDir, other)
    const shared = paths.filter((p) => ownKeys.has(pathKey(p)))
    if (shared.length === 0) continue
    const chosen = (c.config.selected[other.kind] ?? []).includes(other.modelId)
    const facts = factsOf(c.rootDir, other)
    const complete = Result.isFailure(facts) || facts.success.installed
    const uses =
      c.held.has(other.modelId) ||
      ((chosen || !whole) && complete) ||
      paths.some((p) => !ownKeys.has(pathKey(p)) && here(p))
    if (!uses) {
      if (Result.isSuccess(facts) && facts.success.installed) off.push({ id: other.modelId, shared })
      continue
    }
    for (const p of shared) kept.add(pathKey(p))
    if (shared.some(here)) sharedWith.push(other.modelId)
  }
  const files: Array<{ path: string; bytes: number }> = []
  for (const path of own) {
    for (const p of [path, path + ".partial"]) {
      if (files.some((f) => f.path === p)) continue
      // A file that would stay is checked too: a link is why the removal is refused, whoever shares it.
      const info = safeFile(c.rootDir, p)
      if (Result.isFailure(info)) return Result.fail(info.failure)
      if (info.success !== undefined && !kept.has(pathKey(path))) files.push({ path: p, bytes: info.success.size })
    }
  }
  const alsoGone = off.filter(({ shared }) => shared.some((p) => !kept.has(pathKey(p)))).map(({ id }) => id)
  return Result.succeed({ files, bytes: files.reduce((n, f) => n + f.bytes, 0), sharedWith, alsoGone })
}

/** A model as the configuration names it. */
interface Named {
  readonly kind: string
  readonly modelId: string
}

/** The model that takes over as the default of the kind; undefined when nothing else that is on can. */
export const nextDefault = (c: Omit<RemovalContext, "held">, { kind, modelId }: Named): Spec | undefined => {
  const { active, defaultLlms = [], selected } = c.config
  const inOrder = [...(kind === "llm" ? defaultLlms : []), active[kind] ?? "", ...(selected[kind] ?? [])]
  for (const id of inOrder) {
    const s = c.catalog.byId(id)
    if (s === undefined || s.kind !== kind || id === modelId) continue
    if (ineligible(s, c.config.allowExperimental) !== "" || (kind === "llm" && !canBeDefaultLlm(s))) continue
    const facts = factsOf(c.rootDir, s)
    if (Result.isSuccess(facts) && facts.success.installed) return s
  }
  return undefined
}

/**
 * Takes a model out of the configuration. A computer always names a default chat model, so the only one stays
 * named, as on a computer whose first model isn't downloaded yet.
 */
export const deselect = (rootDir: string, catalog: Catalog, config: Config, model: Named): void => {
  const { kind, modelId } = model
  const active = config.active[kind] === modelId
  const listed = kind === "llm" && config.defaultLlms?.includes(modelId) === true
  const rest = (config.defaultLlms ?? []).filter((id) => id !== modelId)
  const listEnds = listed && rest.length < 2
  if (active || listEnds) {
    const next = nextDefault({ rootDir, catalog, config }, model)
    if (kind === "llm" && active && next === undefined) return
    if (active || next !== undefined) config.active[kind] = next?.modelId ?? ""
  }
  config.selected[kind] = (config.selected[kind] ?? []).filter((id) => id !== modelId)
  if (listed) config.defaultLlms = listEnds ? undefined : rest
}

export const inUse = () =>
  refused(409, "model_busy", "This model is working on something. Wait for it to finish, or stop it, then try again.")

const isStarting = () => refused(409, "model_busy", "This model is starting. Wait until it is ready, then try again.")

/** Frees the model's memory, or refuses while it starts or something runs on it. */
const release = (models: ModelManagement, id: string) =>
  Effect.gen(function* () {
    const loaded = loadedRuntime(models, id)
    if (loaded === undefined) return models.heldModels().has(id) ? yield* isStarting() : undefined
    yield* loaded.unload(id, 0).pipe(
      Effect.catch((e) => {
        if (e instanceof NotLoadedError) return Effect.succeed(0)
        return Effect.fail(e instanceof BusyError ? inUse() : new Unavailable({ service: "Model unload" }))
      })
    )
  })

/** Whether path is a real folder of this root, reached without a link. */
const ownFolder = (rootDir: string, path: string): boolean => {
  let current = rootDir
  for (const part of relative(rootDir, path).split(sep)) {
    if (part === ".." || part === "") return false
    current = join(current, part)
    const info = fs.lstatSync(current, { throwIfNoEntry: false })
    if (info === undefined) return true
    if (!info.isDirectory()) return false
  }
  return true
}

const bytesUnder = (dir: string): number => {
  let bytes = 0
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (e.isFile()) bytes += fs.lstatSync(join(e.parentPath, e.name)).size
  }
  return bytes
}

/** What deleting an import frees. Its folder holds copies: a file imported from this computer stays where it was. */
export const importBytes = (rootDir: string, e: Entry): Checked<number> => {
  if (
    !e.imported ||
    !validId(e.model.id, NAMES_HERE) ||
    e.dir !== importedDir(rootDir, e.model.id) ||
    !ownFolder(rootDir, e.dir)
  ) {
    return Result.fail(refused(409, "unsafe_path", "This model's folder isn't one LocalBase made, so it stays."))
  }
  return Result.try({
    try: () => (fs.existsSync(e.dir) ? bytesUnder(e.dir) : 0),
    catch: (cause) => new ManagementFailure({ cause })
  })
}

const deleteImportFiles = (models: ModelManagement, library: Library, e: Entry) =>
  Effect.gen(function* () {
    const bytes = importBytes(library.root.dir, e)
    if (Result.isFailure(bytes)) return yield* Effect.fail(bytes.failure)
    if (models.heldModels().has(e.model.id)) return yield* inUse()
    yield* library.deleteImported(e)
    return bytes.success
  })

/** Refuses the removal of an import that couldn't finish, before anything is unloaded or changed. */
const checkImport = (models: ModelManagement, library: Library, e: Entry) =>
  Effect.suspend(() => {
    if (models.installing !== "") return refused(409, "conflict", "Wait for the current installation to finish.")
    return Effect.asVoid(Effect.fromResult(importBytes(library.root.dir, e)))
  })

const filesKept = () =>
  refused(
    409,
    "conflict",
    "Something else is changing the models on this computer, so this one was not removed and its files are still here. Try again in a moment."
  )

/** Removes a catalog model or an import; the bytes it freed. */
export const removeModel = Effect.fn("library.remove")(function* (
  models: ModelManagement,
  library: Library | undefined,
  id: string,
  actor: Actor
) {
  const spec = models.opts.catalog.byId(id)
  const entry =
    spec !== undefined || library === undefined
      ? undefined
      : yield* library.importedById(id).pipe(Effect.mapError(asFailure))
  let kind: string
  let check: Effect.Effect<void, Refused | ManagementFailure>
  let deleteFiles: Effect.Effect<number, unknown>
  if (spec !== undefined) {
    ;({ kind } = spec)
    check = models.checkRemoval(spec)
    deleteFiles = models.deleteFiles(spec)
  } else if (library !== undefined && entry !== undefined) {
    kind = modelKind(entry.model)
    check = checkImport(models, library, entry)
    deleteFiles = deleteImportFiles(models, library, entry)
  } else return yield* new NotFoundError()
  yield* check
  // The lease comes first, so that a root something else is changing leaves the model as it was.
  const freed = yield* withOperation(
    models.opts.root.dir,
    "remove model",
    Effect.gen(function* () {
      yield* check
      yield* release(models, id)
      yield* models.deselect({ kind, modelId: id })
      return yield* deleteFiles
    })
  ).pipe(
    Effect.mapError((e) => {
      if (e instanceof OperationBusyError) return filesKept()
      return e instanceof Unavailable ? e : asFailure(e)
    })
  )
  if (spec !== undefined) yield* models.noteRemoved(id)
  yield* models.opts.changes.changed("models", actor, { action: "remove", targetKind: "model", targetId: id })
  return freed
}, Effect.uninterruptible)

export type RemoveFailure = Refused | ManagementFailure | NotFoundError | Unavailable
