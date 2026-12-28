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
import { modelKind, validId } from "../models/model.ts"
import { BusyError, NotLoadedError } from "../runtime/errors.ts"
import type { Actor } from "../shared/changeLog.ts"
import { type Refused, refused, Unavailable } from "../shared/refusal.ts"
import type { Config } from "../store/config.ts"
import { artifactPaths, asFailure, type Checked, factsOf, ManagementFailure, safeFile } from "./files.ts"
import { deleteImport } from "./imports.ts"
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
}

/** The files as a file system that ignores case tells them apart. */
const pathKey = (path: string): string => path.toLowerCase()

/**
 * The files removing spec deletes, unfinished downloads included. A file another model uses stays: one
 * that is loaded, chosen and complete, or has files of its own here.
 */
export const planRemoval = (c: RemovalContext, spec: Spec): Checked<Removal> => {
  const own = artifactPaths(c.rootDir, spec)
  const ownKeys = new Set(own.map(pathKey))
  const here = (path: string) =>
    [path, path + ".partial"].some((p) => {
      const info = safeFile(c.rootDir, p)
      return Result.isFailure(info) || info.success !== undefined
    })
  const kept = new Set<string>()
  const sharedWith: Array<string> = []
  for (const other of c.catalog.all()) {
    if (other.modelId === spec.modelId) continue
    const paths = artifactPaths(c.rootDir, other)
    const shared = paths.filter((p) => ownKeys.has(pathKey(p)))
    if (shared.length === 0) continue
    const chosen = (c.config.selected[other.kind] ?? []).includes(other.modelId)
    const facts = factsOf(c.rootDir, other)
    const complete = Result.isFailure(facts) || facts.success.installed
    const uses =
      c.held.has(other.modelId) || (chosen && complete) || paths.some((p) => !ownKeys.has(pathKey(p)) && here(p))
    if (!uses) continue
    for (const p of shared) kept.add(pathKey(p))
    if (shared.some(here)) sharedWith.push(other.modelId)
  }
  const files: Array<{ path: string; bytes: number }> = []
  for (const path of own) {
    if (kept.has(pathKey(path))) continue
    for (const p of [path, path + ".partial"]) {
      if (files.some((f) => f.path === p)) continue
      const info = safeFile(c.rootDir, p)
      if (Result.isFailure(info)) return Result.fail(info.failure)
      if (info.success !== undefined) files.push({ path: p, bytes: info.success.size })
    }
  }
  return Result.succeed({ files, bytes: files.reduce((n, f) => n + f.bytes, 0), sharedWith })
}

/** A model as the configuration names it. */
interface Named {
  readonly kind: string
  readonly modelId: string
}

/** The model that takes over as the default of the kind; undefined when nothing else here can. */
export const nextDefault = (c: Omit<RemovalContext, "held">, { kind, modelId }: Named): Spec | undefined => {
  const usable = c.catalog.all().filter((s) => {
    if (s.kind !== kind || s.modelId === modelId || ineligible(s, c.config.allowExperimental) !== "") return false
    if (kind === "llm" && !canBeDefaultLlm(s)) return false
    const facts = factsOf(c.rootDir, s)
    return Result.isSuccess(facts) && facts.success.installed
  })
  const preferred = [...((kind === "llm" ? c.config.defaultLlms : undefined) ?? []), ...(c.config.selected[kind] ?? [])]
  for (const id of preferred) {
    const found = usable.find((s) => s.modelId === id)
    if (found !== undefined) return found
  }
  return usable[0]
}

/**
 * Takes a model out of the configuration. A computer always names a default chat model, so the only one stays
 * named, as on a computer whose first model isn't downloaded yet.
 */
export const deselect = (rootDir: string, catalog: Catalog, config: Config, model: Named): void => {
  const { kind, modelId } = model
  const next = config.active[kind] === modelId ? nextDefault({ rootDir, catalog, config }, model) : undefined
  if (kind === "llm" && config.active[kind] === modelId && next === undefined) return
  const selected = (config.selected[kind] ?? []).filter((id) => id !== modelId)
  if (config.active[kind] === modelId) {
    config.active[kind] = next?.modelId ?? ""
    if (next !== undefined && !selected.includes(next.modelId)) selected.push(next.modelId)
  }
  config.selected[kind] = selected
  if (config.defaultLlms?.includes(modelId) === true) {
    const rest = config.defaultLlms.filter((id) => id !== modelId)
    config.defaultLlms = rest.length >= 2 ? rest : undefined
    if (rest.length === 1) config.active["llm"] = rest[0]!
  }
}

const inUse = () =>
  refused(409, "model_busy", "This model is working on something. Wait for it to finish, or stop it, then try again.")

/** Frees the model's memory, or refuses while something runs on it. */
const release = (models: ModelManagement, id: string) =>
  Effect.gen(function* () {
    const loaded = loadedRuntime(models, id)
    if (loaded === undefined) return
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
  if (!e.imported || !validId(e.model.id) || e.dir !== importedDir(rootDir, e.model.id) || !ownFolder(rootDir, e.dir)) {
    return Result.fail(refused(409, "unsafe_path", "This model's folder isn't one LocalBase made, so it stays."))
  }
  return Result.try({
    try: () => (fs.existsSync(e.dir) ? bytesUnder(e.dir) : 0),
    catch: (cause) => new ManagementFailure({ cause })
  })
}

const removeImport = (models: ModelManagement, library: Library, e: Entry) =>
  Effect.gen(function* () {
    if (models.installing !== "") {
      return yield* refused(409, "conflict", "Wait for the current installation to finish.")
    }
    const bytes = importBytes(library.root.dir, e)
    if (Result.isFailure(bytes)) return yield* Effect.fail(bytes.failure)
    yield* release(models, e.model.id)
    if (models.heldModels().has(e.model.id)) return yield* inUse()
    const named = { kind: modelKind(e.model), modelId: e.model.id }
    const config = models.llm.config()
    if (config.active[named.kind] === named.modelId || config.selected[named.kind]?.includes(named.modelId)) {
      yield* models.updateConfig((c) => {
        deselect(library.root.dir, models.opts.catalog, c, named)
        return Result.succeed(undefined)
      })
    }
    yield* deleteImport(library, e).pipe(Effect.mapError(asFailure))
    return bytes.success
  })

/** Removes a catalog model or an import; the bytes it freed. */
export const removeModel = Effect.fn("library.remove")(function* (
  models: ModelManagement,
  library: Library | undefined,
  id: string,
  actor: Actor
) {
  const spec = models.opts.catalog.byId(id)
  let freed: number
  if (spec === undefined) {
    const entry = library === undefined ? undefined : yield* library.importedById(id).pipe(Effect.mapError(asFailure))
    if (library === undefined || entry === undefined) return yield* new NotFoundError()
    freed = yield* removeImport(models, library, entry)
  } else {
    yield* models.checkRemoval(spec)
    yield* release(models, id)
    if (models.heldModels().has(id)) return yield* inUse()
    freed = yield* models.removeInstalled(spec)
  }
  yield* models.opts.changes.changed("models", actor, { action: "remove", targetKind: "model", targetId: id })
  return freed
}, Effect.uninterruptible)

export type RemoveFailure = Refused | ManagementFailure | NotFoundError | Unavailable
