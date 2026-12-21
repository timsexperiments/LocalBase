// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The effective catalog (internal/catalog/catalog.go): the built-in catalog, then the remote feed,
 * then user entries from `<root>/catalog.d/`, lowest first (TS composeCatalog). A new modelId adds a
 * model; an existing one is a shallow patch where each top-level key replaces the lower value whole.
 * Invalid entries are skipped and reported as diagnostics; they never stop startup.
 */
import { Data, Effect, Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { compareBytes } from "../structuredoutput/gojson.ts"
import { goQuote } from "../termsafe/termsafe.ts"
import { parse as parseJson } from "../jsjson/jsjson.ts"
import { marshalSorted } from "../obs/json.ts"
import {
  type Annotation,
  type AnnotationSummary,
  huggingFaceRepoOf,
  type MemoryPeak,
  summarizeAnnotation
} from "./annotations.ts"
import { builtInEntries, formerEntriesRaw } from "./builtin.ts"
import {
  artifactSource,
  decodeStrict,
  describeDecodeError,
  hasCapability,
  LAUNCH_SHAPED,
  primary,
  SPEC_KEY_ORDER,
  SPEC_KEYS,
  type Spec,
  type Unsupported,
  userControlled
} from "./spec.ts"

type JsonObject = { readonly [k: string]: unknown }
const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v)

/** A skipped catalog file or feed entry; it never stops startup. */
export interface Diagnostic {
  /** remote | user */
  readonly tier: string
  readonly path: string
  readonly modelId: string
  readonly message: string
}

/** The downloaded community feed: its entries (built-in ids already left out) and its annotations. */
export interface RemoteLayer {
  readonly url: string
  readonly entries: ReadonlyArray<unknown>
  readonly annotations: ReadonlyArray<Annotation>
}

/** A user catalog file that could be read: its path and its JSON value. */
export interface UserFile {
  readonly path: string
  readonly data: unknown
}

/** The embedded catalog data does not decode: a build defect, as Go's LoadLayers error. */
export class CatalogLoadError extends Data.TaggedError("CatalogLoadError")<{ readonly message: string }> {}

interface Parts {
  readonly models: ReadonlyArray<Spec>
  readonly diagnostics: ReadonlyArray<Diagnostic>
  readonly annotations: ReadonlyArray<Annotation>
}

const lower = (s: string) => s.toLowerCase()

/** Where a model's primary file lives: repository, revision (lower case) and path. */
export const primaryKey = (
  s: Spec
): { readonly repo: string; readonly revision: string; readonly file: string } | undefined => {
  const a = s.artifacts.find((x) => x.role === "primary")
  if (a === undefined) return undefined
  const src = artifactSource(a)
  const repo = huggingFaceRepoOf(src.repositoryUrl !== "" ? src.repositoryUrl : s.source)
  if (repo === "") return undefined
  return { repo, revision: lower(src.revision !== "" ? src.revision : s.repositoryRevision), file: a.sourcePath }
}

/**
 * The effective catalog. A gateway replaces its contents in place when the remote feed updates
 * ({@link Catalog.replace}), so every holder sees the new one.
 */
export class Catalog {
  #models: ReadonlyArray<Spec>
  #diagnostics: ReadonlyArray<Diagnostic>
  #annotations: ReadonlyArray<Annotation>
  #byId: ReadonlyMap<string, Spec>
  #byRepo: ReadonlyMap<string, ReadonlyArray<number>>

  constructor(parts: Parts = { models: [], diagnostics: [], annotations: [] }) {
    this.#models = parts.models
    this.#diagnostics = parts.diagnostics
    this.#annotations = parts.annotations
    this.#byId = new Map(parts.models.map((m) => [m.modelId, m]))
    const byRepo = new Map<string, Array<number>>()
    parts.annotations.forEach((a, i) => {
      const k = lower(a.repo)
      byRepo.set(k, [...(byRepo.get(k) ?? []), i])
    })
    this.#byRepo = byRepo
  }

  /** The models, in catalog order. */
  get models(): ReadonlyArray<Spec> {
    return this.#models
  }
  /** Every skipped entry. */
  get diagnostics(): ReadonlyArray<Diagnostic> {
    return this.#diagnostics
  }
  /** The feed annotations in force. */
  get annotations(): ReadonlyArray<Annotation> {
    return this.#annotations
  }

  byId(id: string): Spec | undefined {
    return this.#byId.get(id)
  }

  /** The models in catalog order (Go's All). */
  all(): ReadonlyArray<Spec> {
    return this.#models
  }

  /** Swaps in a reloaded catalog. */
  replace(next: Catalog): void {
    this.#models = next.#models
    this.#diagnostics = next.#diagnostics
    this.#annotations = next.#annotations
    this.#byId = next.#byId
    this.#byRepo = next.#byRepo
  }

  /**
   * A model's annotation: an exact repo + revision (+ file) match first, else one for the same
   * model id and repository at another revision (shown, never applied).
   */
  annotationFor(s: Spec): { readonly annotation: Annotation; readonly exact: boolean } | undefined {
    const key = primaryKey(s)
    if (key === undefined) return undefined
    const idx = this.#byRepo.get(lower(key.repo)) ?? []
    for (const i of idx) {
      const x = this.#annotations[i]
      if (x !== undefined && lower(x.revision) === key.revision && (x.file === "" || x.file === key.file)) {
        return { annotation: x, exact: true }
      }
    }
    for (const i of idx) {
      const x = this.#annotations[i]
      if (x !== undefined && x.modelId === s.modelId) return { annotation: x, exact: false }
    }
    return undefined
  }

  /**
   * The measured peaks memory planning may use: only from an exact match, and, when it carries a
   * recipe, the same primary sha256.
   */
  plannableFeedPeaks(s: Spec): ReadonlyArray<MemoryPeak> {
    const found = this.annotationFor(s)
    if (found === undefined || !found.exact) return []
    const pinned = lower(primary(s)?.sha256 ?? "")
    const recipePrimary = found.annotation.recipe?.files.find((f) => f.role === "primary")
    if (recipePrimary !== undefined && pinned !== "" && lower(recipePrimary.sha256) !== pinned) return []
    return found.annotation.memoryPeaks
  }

  /**
   * The feed's capability marks that apply: exact matches only, minus marks the spec has, minus
   * capabilities a user-controlled entry declares.
   */
  appliedFeedMarks(s: Spec): ReadonlyArray<Unsupported> {
    const found = this.annotationFor(s)
    if (found === undefined || !found.exact) return []
    return found.annotation.unsupportedCapabilities.filter(
      (m) => !s.unsupportedCapabilities.some((u) => u.id === m.id) && !(userControlled(s) && hasCapability(s, m.id))
    )
  }

  /** The spec's own marks followed by the feed marks that apply. */
  effectiveUnsupported(s: Spec): ReadonlyArray<Unsupported> {
    const feed = this.appliedFeedMarks(s)
    return feed.length === 0 ? s.unsupportedCapabilities : [...s.unsupportedCapabilities, ...feed]
  }

  /** A model's annotation summary, or undefined. */
  annotationSummaryFor(s: Spec): AnnotationSummary | undefined {
    const found = this.annotationFor(s)
    if (found === undefined) return undefined
    const applied = new Set(this.appliedFeedMarks(s).map((m) => m.id))
    return summarizeAnnotation(found.annotation, found.exact, applied)
  }

  /** Every annotation for a repository, any revision. */
  annotationsForRepo(repo: string): ReadonlyArray<Annotation> {
    return (this.#byRepo.get(lower(repo)) ?? []).flatMap((i) => {
      const a = this.#annotations[i]
      return a === undefined ? [] : [a]
    })
  }

  /** The published annotation whose recipe installs modelId. */
  recipeAnnotation(modelId: string): Annotation | undefined {
    return this.#annotations.find((a) => a.recipe?.modelId === modelId)
  }
}

// ---- composing the layers

interface Layered {
  readonly raw: JsonObject
  readonly trust: string
  readonly origin: string
  readonly tier: string
  readonly path: string
  readonly patched: ReadonlyArray<string>
}

/** Go's reflect.DeepEqual of two decoded JSON values. */
const sameJson = (a: unknown, b: unknown): boolean => {
  if (a === undefined || b === undefined) return false
  return marshalSorted(a) === marshalSorted(b)
}

/**
 * The fields that pin each artifact's download, canonical and sorted (TS artifactPin).
 */
const pinnedFiles = (raw: unknown): ReadonlyArray<string> | undefined => {
  if (!Array.isArray(raw) || !raw.every(isObject)) return undefined
  return raw
    .map((a: JsonObject) => {
      const pin: Record<string, unknown> = {}
      for (const k of ["sourcePath", "filename", "expectedSizeBytes", "sha256", "source"]) {
        if (Object.hasOwn(a, k)) {
          const v = a[k]
          pin[k] = k === "sha256" && typeof v === "string" ? v.toLowerCase() : v
        }
      }
      return marshalSorted(pin)
    })
    .sort(compareBytes)
}

/**
 * A complete user spec for a built-in id that pins the built-in's repository, revision and files
 * exactly (a model added before it joined the built-in catalog). It is set aside so the built-in
 * entry applies as shipped (TS supersededByBuiltIn).
 */
const supersededByBuiltIn = (builtIn: JsonObject, user: JsonObject): boolean => {
  if (Result.isFailure(decodeStrict(user))) return false
  const field = (m: JsonObject, k: string): string => {
    const v = m[k]
    return JSON.stringify(k === "source" && typeof v === "string" ? v.replace(/\/+$/, "") : (v ?? null))
  }
  for (const k of ["source", "repositoryRevision", "kind"]) {
    if (field(builtIn, k) !== field(user, k)) return false
  }
  const a = pinnedFiles(builtIn["artifacts"])
  const b = pinnedFiles(user["artifacts"])
  if (a === undefined || b === undefined) return a === b
  return a.length === b.length && a.every((x, i) => x === b[i])
}

const modelIdOf = (m: JsonObject): string | undefined => {
  const id = m["modelId"]
  return typeof id === "string" ? id : undefined
}

/**
 * Takes out feed entries that name a file another model uses. Every model of a kind shares a
 * directory, and installing an entry replaces whatever has its file's name, so such an entry would
 * take that file's place under the other model's name. The same bytes under the same name take
 * nothing from anyone. A disk may not care about case.
 */
const dropFeedEntriesTakingFiles = (models: ReadonlyArray<Spec>, diagnostics: Array<Diagnostic>): Array<Spec> => {
  const owners = new Map<string, { readonly modelId: string; readonly sha: string }>()
  const key = (s: Spec, filename: string) => `${s.kind}/${filename.toLowerCase()}`
  const claim = (s: Spec) => {
    for (const a of s.artifacts) {
      if (!owners.has(key(s, a.filename))) owners.set(key(s, a.filename), { modelId: s.modelId, sha: a.sha256 })
    }
  }
  for (const s of models) if (s.origin !== "remote") claim(s)
  const kept: Array<Spec> = []
  next: for (const s of models) {
    if (s.origin === "remote") {
      for (const a of s.artifacts) {
        const o = owners.get(key(s, a.filename))
        if (o !== undefined && (a.sha256 === "" || a.sha256.toLowerCase() !== o.sha.toLowerCase())) {
          diagnostics.push({
            tier: "remote",
            path: s.layerPath,
            modelId: s.modelId,
            message: `Skipped: its file ${goQuote(a.filename)} would replace the one ${o.modelId} uses.`
          })
          continue next
        }
      }
      claim(s)
    }
    kept.push(s)
  }
  return kept
}

const unknownKeys = (m: JsonObject) => Object.keys(m).filter((k) => !SPEC_KEYS.has(k))

/**
 * The catalog from the built-in entries, the remote layer (undefined when the feed is off or not
 * downloaded) and the user files, lowest first.
 */
export const composeLayers = (
  files: ReadonlyArray<UserFile>,
  fileDiagnostics: ReadonlyArray<Diagnostic>,
  remote: RemoteLayer | undefined
): Result.Result<Catalog, CatalogLoadError> => {
  const entries = new Map<string, Layered>()
  const ids: Array<string> = []
  for (const raw of builtInEntries()) {
    const id = modelIdOf(raw) ?? ""
    entries.set(id, { raw, trust: "qualified", origin: "built-in", tier: "built-in", path: "", patched: [] })
    ids.push(id)
  }
  const diagnostics: Array<Diagnostic> = []
  let annotations: ReadonlyArray<Annotation> = []
  if (remote !== undefined) {
    const seen = new Map<string, string>()
    remote.entries.forEach((data, i) => {
      const path = `${remote.url}#models[${i}]`
      const report = (modelId: string, message: string) => diagnostics.push({ tier: "remote", path, modelId, message })
      if (!isObject(data)) return report("", "The file must contain one JSON object (a model spec).")
      const id = modelIdOf(data)
      if (id === undefined || id === "") return report("", `The entry needs a non-empty "modelId".`)
      if (entries.get(id)?.origin === "built-in") return // the binary's own entry wins
      const unknown = unknownKeys(data)
      if (unknown.length > 0) return report(id, `Unknown field(s): ${unknown.join(", ")}.`)
      const earlier = seen.get(id)
      if (earlier !== undefined) return report(id, `Duplicate entry for ${goQuote(id)}; ${earlier} wins.`)
      const decoded = decodeStrict(data)
      if (Result.isFailure(decoded)) return report(id, "The entry is invalid: " + decoded.failure.message)
      seen.set(id, path)
      entries.set(id, { raw: data, trust: "community", origin: "remote", tier: "remote", path, patched: [] })
      ids.push(id)
    })
    annotations = remote.annotations
  }
  diagnostics.push(...fileDiagnostics)
  const seen = new Map<string, string>()
  for (const f of files) {
    const path = f.path
    const report = (modelId: string, message: string) => diagnostics.push({ tier: "user", path, modelId, message })
    const m = f.data
    if (!isObject(m)) {
      report("", "The file must contain one JSON object (a model spec).")
      continue
    }
    const id = modelIdOf(m)
    if (id === undefined || id === "") {
      report("", `The entry needs a non-empty "modelId".`)
      continue
    }
    const unknown = unknownKeys(m)
    if (unknown.length > 0) {
      report(id, `Unknown field(s): ${unknown.join(", ")}.`)
      continue
    }
    const earlier = seen.get(id)
    if (earlier !== undefined) {
      report(id, `Duplicate entry for ${goQuote(id)}; ${earlier} wins.`)
      continue
    }
    const base = entries.get(id)
    if (base !== undefined && base.tier === "built-in" && supersededByBuiltIn(base.raw, m)) {
      // Added before it joined the built-in catalog: the built-in entry describes the same files.
      seen.set(id, path)
      continue
    }
    const merged: Record<string, unknown> = base !== undefined ? { ...base.raw } : {}
    let changedLaunch = false
    const changed = new Set<string>()
    for (const [k, v] of Object.entries(m)) {
      if (base !== undefined && !sameJson(base.raw[k], v)) {
        changed.add(k)
        changedLaunch = changedLaunch || LAUNCH_SHAPED.has(k)
      }
      merged[k] = v
    }
    const decoded = decodeStrict(merged)
    if (Result.isFailure(decoded)) {
      const prefix = base !== undefined ? "The patched entry is invalid: " : "The entry is invalid: "
      report(id, prefix + describeDecodeError(decoded.failure))
      continue
    }
    seen.set(id, path)
    if (base === undefined) {
      entries.set(id, { raw: merged, trust: "user", origin: "user", tier: "user", path, patched: [] })
      ids.push(id)
      continue
    }
    entries.set(id, {
      raw: merged,
      trust: changedLaunch && (base.trust === "qualified" || base.trust === "community") ? "modified" : base.trust,
      origin: base.origin,
      tier: "user",
      path,
      patched: SPEC_KEY_ORDER.filter((k) => changed.has(k) || base.patched.includes(k))
    })
  }
  const models: Array<Spec> = []
  for (const id of ids) {
    const e = entries.get(id)
    if (e === undefined) continue
    const decoded = decodeStrict(e.raw)
    if (Result.isFailure(decoded)) {
      return Result.fail(new CatalogLoadError({ message: `catalog entry ${id}: ${decoded.failure.message}` }))
    }
    models.push({
      ...decoded.success,
      trust: e.trust,
      origin: e.origin,
      tier: e.tier,
      layerPath: e.path,
      patchedFields: [...e.patched]
    })
  }
  const kept = dropFeedEntriesTakingFiles(models, diagnostics)
  return Result.succeed(new Catalog({ models: kept, diagnostics, annotations }))
}

// ---- the user layer

/** Go's text for a failed system call: `op path: reason`. */
export const goPathError = (op: string, path: string, e: unknown): string => {
  const code = typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : ""
  const reasons: Record<string, string> = {
    EACCES: "permission denied",
    EPERM: "operation not permitted",
    ENOENT: "no such file or directory",
    ENOTDIR: "not a directory",
    EISDIR: "is a directory",
    ELOOP: "too many levels of symbolic links",
    EMFILE: "too many open files",
    ENAMETOOLONG: "file name too long"
  }
  const reason = reasons[code] ?? (e instanceof Error ? e.message : String(e))
  return `${op} ${path}: ${reason}`
}

const errnoOf = (e: unknown) =>
  typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : undefined

const MAX_USER_FILE = 1 << 20

/**
 * catalog.d/*.json in name order (TS loadUserCatalogLayer); files it cannot use are reported, not
 * fatal.
 */
export const readUserLayer = (
  dir: string
): { readonly files: ReadonlyArray<UserFile>; readonly diagnostics: ReadonlyArray<Diagnostic> } => {
  let names: Array<string>
  try {
    names = fs.readdirSync(dir).sort(compareBytes)
  } catch (e) {
    const code = errnoOf(e)
    if (code === "ENOENT" || code === "ENOTDIR") return { files: [], diagnostics: [] }
    return {
      files: [],
      diagnostics: [
        {
          tier: "user",
          path: dir,
          modelId: "",
          message: "The user catalog directory could not be read: " + goPathError("open", dir, e)
        }
      ]
    }
  }
  const files: Array<UserFile> = []
  const diagnostics: Array<Diagnostic> = []
  const skip = (path: string, message: string) => diagnostics.push({ tier: "user", path, modelId: "", message })
  for (const n of names) {
    if (!n.endsWith(".json")) continue
    const path = join(dir, n)
    let st: fs.Stats
    try {
      st = fs.lstatSync(path)
    } catch (e) {
      skip(path, `Skipped: unreadable (${goPathError("lstat", path, e)}).`)
      continue
    }
    if (!st.isFile()) {
      skip(path, "Skipped: not a regular file.")
      continue
    }
    if (st.size > MAX_USER_FILE) {
      skip(path, "Skipped: larger than 1 MiB.")
      continue
    }
    let bytes: Uint8Array
    try {
      bytes = fs.readFileSync(path)
    } catch (e) {
      skip(path, `Skipped: unreadable (${goPathError("open", path, e)}).`)
      continue
    }
    const parsed = parseJson(bytes)
    if (Result.isFailure(parsed)) {
      skip(path, `Skipped: invalid JSON (${parsed.failure.message}).`)
      continue
    }
    files.push({ path, data: parsed.success })
  }
  return { files, diagnostics }
}

// ---- loading

/**
 * The built-in catalog, the remote layer (undefined when the feed is off or not downloaded) and
 * the user layer under userDir ("" for none).
 */
export const loadLayers = Effect.fn("catalog.loadLayers")(function* (userDir: string, remote?: RemoteLayer) {
  const user = userDir === "" ? { files: [], diagnostics: [] } : readUserLayer(userDir)
  return yield* Effect.fromResult(composeLayers(user.files, user.diagnostics, remote))
})

/** The built-in catalog and the user layer under userDir ("" for none). */
export const load = (userDir: string) => loadLayers(userDir)

/**
 * The built-in catalog plus every former entry as a user entry: an install that kept them all
 * after upgrading (TS keepFormerCatalogEntries, for tests whose fixtures are former entries).
 */
export const loadWithFormer = Effect.fn("catalog.loadWithFormer")(function* () {
  const files = formerEntriesRaw().map((data, i) => ({ path: `/former/${i}.json`, data }))
  return yield* Effect.fromResult(composeLayers(files, [], undefined))
})

/** The built-in catalog alone, synchronously: for the gateway's default layer and tests. */
export const builtInCatalog = (): Catalog => {
  const r = composeLayers([], [], undefined)
  if (Result.isSuccess(r)) return r.success
  return new Catalog()
}
