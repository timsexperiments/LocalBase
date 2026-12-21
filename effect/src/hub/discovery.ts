// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Model discovery (internal/hub/discovery.go; TS models/discovery.ts): search results with the
 * files `models add` would pin and how each fits this machine, and the add step. The CLI and the
 * gateway share it, so both write the same entries.
 */
import { Data, Effect, Result } from "effect"
import { type AnnotationSummary, summarizeAnnotation, type Annotation } from "../catalog/annotations.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { decodeSpec, type Spec, type Unsupported } from "../catalog/spec.ts"
import { writeUserEntry } from "../catalog/user.ts"
import { toFixed1 } from "../jsjson/jsjson.ts"
import { fitFor } from "../runtime/fit.ts"
import { goQuote } from "../termsafe/termsafe.ts"
import { entryChoices } from "./choices.ts"
import { type Client, type Hit, type ModelInfo, repoUrl } from "./client.ts"
import { type Entry, generateEntry, isJsonObject, type JsonObject } from "./entry.ts"
import { HubError, type InvalidRepoError, quantOf } from "./reference.ts"

const MAX_CHOICES = 40
const PREVIEW_CONCURRENT = 4
const MAX_CATALOG_NOTES = 3

/** CatalogOwner: the tier that provides modelId ("" when none). */
export const catalogOwner = (cat: Catalog, modelId: string): string => cat.byId(modelId)?.origin ?? ""

/** A discovery choice's memory verdict. */
export interface Fit {
  readonly verdict: string
  readonly minVramGb: number
  readonly message: string
}

/** One file a repository could be added with (Go's JSON shape). */
export interface Choice {
  readonly path: string
  readonly sizeBytes: number
  readonly partCount: number
  readonly quant: string | null
  readonly modelId: string
  readonly existing: string | null
  readonly fit: Fit | null
  readonly annotation: AnnotationSummary | null
}

/** What adding a repository would pin. */
export interface Preview {
  readonly kind: string
  readonly choices: ReadonlyArray<Choice>
  readonly defaultPath: string | null
}

/** A feed annotation shown beside a search result: the summary's fields, then these. */
export interface CatalogNote extends AnnotationSummary {
  readonly displayName: string | null
  readonly installable: boolean
}

const strOrNull = (s: string): string | null => (s === "" ? null : s)

const sameRevision = (a: Annotation, sha: string): boolean =>
  sha !== "" && a.revision.toLowerCase() === sha.toLowerCase()

/** The feed annotation for one file of a repository: the current revision's first, else one for another revision. */
export const annotationForFile = (
  cat: Catalog,
  repo: string,
  sha: string,
  path: string
): { readonly annotation: Annotation; readonly match: boolean } | undefined => {
  const candidates = cat.annotationsForRepo(repo).filter((a) => a.file === "" || a.file === path)
  const exact = candidates.find((a) => sameRevision(a, sha))
  if (exact !== undefined) return { annotation: exact, match: true }
  const other = candidates[0]
  return other === undefined ? undefined : { annotation: other, match: false }
}

const choiceAnnotation = (cat: Catalog, info: ModelInfo, path: string): AnnotationSummary | null => {
  const found = annotationForFile(cat, info.id, info.sha, path)
  if (found === undefined) return null
  const applied = new Set(found.match ? found.annotation.unsupportedCapabilities.map((m) => m.id) : [])
  return summarizeAnnotation(found.annotation, found.match, applied)
}

/** CatalogNotes: the feed annotations shown beside a search result, recipes first. */
export const catalogNotes = (cat: Catalog, repo: string, sha: string): Array<CatalogNote> => {
  const rank = (a: Annotation) => (a.recipe !== undefined ? 0 : 2) + (a.status === "" ? 1 : 0)
  const anns = [...cat.annotationsForRepo(repo)].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_CATALOG_NOTES)
  return anns.map((a) => {
    const s = a.modelId !== "" ? cat.byId(a.modelId) : undefined
    return {
      ...summarizeAnnotation(a, sameRevision(a, sha), new Set()),
      displayName: s !== undefined && s.displayName !== "" ? s.displayName : null,
      installable: a.recipe !== undefined && cat.byId(a.recipe.modelId) !== undefined
    }
  })
}

/** Unsupported as Go's json.Marshal writes it. */
const unsupportedJson = (m: Unsupported): JsonObject => ({
  id: m.id,
  supported: m.supported,
  source: m.source,
  verified: m.verified,
  reason: m.reason
})

/**
 * WithFeedMarks writes the feed's verified-unsupported marks into a generated entry, removing the
 * marked ids from its capabilities.
 */
export const withFeedMarks = (spec: JsonObject, marks: ReadonlyArray<Unsupported>): JsonObject => {
  if (marks.length === 0) return spec
  const ids = new Set(marks.map((m) => m.id))
  const out: JsonObject = { ...spec }
  const caps = spec["capabilities"]
  if (Array.isArray(caps)) {
    out["capabilities"] = caps.filter((c: unknown) => {
      let id = typeof c === "string" ? c : ""
      if (isJsonObject(c)) {
        const v = c["id"]
        id = typeof v === "string" ? v : ""
      }
      return !ids.has(id)
    })
  }
  out["unsupportedCapabilities"] = marks.map(unsupportedJson)
  return out
}

/** A generated entry's fit, as TS evaluateModelFit. */
export const fitOf = (cat: Catalog, spec: JsonObject, systemGB: number): Fit | null => {
  const decoded = decodeSpec(JSON.stringify(spec))
  if (Result.isFailure(decoded)) return null
  let s: Spec = decoded.success
  // Reference measurements follow the id's catalog provenance, as TS usesReferenceMeasurements does.
  const existing = cat.byId(s.modelId)
  if (existing !== undefined) s = { ...s, trust: existing.trust, origin: existing.origin, tier: existing.tier }
  const f = fitFor(s, systemGB, undefined, [], cat.plannableFeedPeaks(s))
  return {
    verdict: f.fit,
    minVramGb: f.minVramGb,
    message:
      f.fit === "wont-fit"
        ? `Requires ${f.minVramGb}GB (${f.source}), you have ${systemGB}GB`
        : `Leaves ${toFixed1(systemGB - f.minVramGb)}GB headroom (${f.source})`
  }
}

/** Every file the entry downloads, shared encoders included. */
const downloadBytes = (e: Entry): number => {
  const weights = e.weights.reduce((n, w) => n + w.size, 0)
  let pinned = 0
  const arts = e.spec["artifacts"]
  if (Array.isArray(arts)) {
    for (const a of arts) {
      if (isJsonObject(a)) {
        const v = a["expectedSizeBytes"]
        if (typeof v === "number") pinned += Math.trunc(v)
      }
    }
  }
  return Math.max(weights, pinned)
}

/** What adding a repository would pin, with each choice's fit on a machine of systemGB. */
export const previewFor = (cat: Catalog, info: ModelInfo, systemGB: number): Result.Result<Preview, HubError> => {
  const availableR = entryChoices(info)
  if (Result.isFailure(availableR)) return Result.fail(availableR.failure)
  const available = availableR.success
  const choices: Array<Choice> = []
  for (const f of available.files.slice(0, MAX_CHOICES)) {
    const r = generateEntry(cat, info, { repo: info.id, selector: f.path }, "")
    if (Result.isFailure(r)) continue
    const e = r.success
    choices.push({
      path: f.path,
      sizeBytes: downloadBytes(e),
      partCount: e.weights.length,
      quant: strOrNull(quantOf(f.path)),
      modelId: e.modelId,
      existing: strOrNull(catalogOwner(cat, e.modelId)),
      fit: fitOf(cat, e.spec, systemGB),
      annotation: choiceAnnotation(cat, info, f.path)
    })
  }
  if (choices.length === 0) return Result.fail(HubError.of(info.id + " has no files models add can use."))
  const addable = (c: Choice) => c.existing === null || c.existing === "user"
  const preferred =
    available.default !== undefined ? choices.find((c) => c.path === available.default?.path) : undefined
  const fallback = choices.length === 1 || available.default !== undefined ? choices.find(addable) : undefined
  const picked = preferred !== undefined && addable(preferred) ? preferred : fallback
  return Result.succeed({ kind: available.kind, choices, defaultPath: picked?.path ?? null })
}

/** A search result with its preview: the hit's fields, then these (Go's JSON shape). */
export interface DiscoveryHit extends Hit {
  readonly url: string
  readonly preview: Preview | null
  readonly reason: string | null
  readonly reasonCode?: string
  readonly catalog: ReadonlyArray<CatalogNote>
}

/** Discover searches the Hub and previews the most downloaded addable results (at most previewLimit). */
export const discover = (
  c: Client,
  cat: Catalog,
  kind: string,
  query: string,
  systemGB: number,
  limitIn: number,
  previewLimitIn: number
): Effect.Effect<{ readonly hits: Array<DiscoveryHit>; readonly cached: boolean }, HubError> =>
  Effect.gen(function* () {
    const limit = limitIn <= 0 ? 20 : limitIn
    let budget = previewLimitIn <= 0 ? 12 : previewLimitIn
    const { hits, cached } = yield* c.search(kind, query, limit)
    // Previews are taken in result order, as TS hands them out.
    const previewed = hits.map((h) => {
      if (h.likely.kind !== null && budget > 0) {
        budget--
        return true
      }
      return false
    })
    const out = yield* Effect.forEach(
      hits,
      (h, i) =>
        Effect.gen(function* () {
          const base = { ...h, url: repoUrl(h.repo) }
          if (h.likely.kind === null) {
            return { ...base, preview: null, reason: h.likely.label, catalog: catalogNotes(cat, h.repo, h.sha ?? "") }
          }
          if (!previewed[i]) {
            return { ...base, preview: null, reason: null, catalog: catalogNotes(cat, h.repo, h.sha ?? "") }
          }
          const info = yield* Effect.result(c.modelInfo(h.repo))
          const notesSha = info._tag === "Success" ? info.success.sha : (h.sha ?? "")
          const preview: Result.Result<Preview, HubError | InvalidRepoError> =
            info._tag === "Success" ? previewFor(cat, info.success, systemGB) : Result.fail(info.failure)
          if (Result.isSuccess(preview)) {
            return { ...base, preview: preview.success, reason: null, catalog: catalogNotes(cat, h.repo, notesSha) }
          }
          const err = preview.failure
          const hub = err instanceof HubError ? err : undefined
          return {
            ...base,
            preview: null,
            reason: hub?.message ?? "Could not read this repository from Hugging Face.",
            ...(hub !== undefined && hub.code !== "" ? { reasonCode: hub.code } : {}),
            catalog: catalogNotes(cat, h.repo, notesSha)
          }
        }),
      { concurrency: PREVIEW_CONCURRENT }
    )
    return { hits: out, cached }
  }).pipe(Effect.withSpan("hub.discover"))

/** PreviewRepository previews one repository. */
export const previewRepository = (
  c: Client,
  cat: Catalog,
  repo: string,
  systemGB: number
): Effect.Effect<Preview, HubError | InvalidRepoError> =>
  c.modelInfo(repo).pipe(Effect.flatMap((info) => Effect.fromResult(previewFor(cat, info, systemGB))))

/** ConflictError: a built-in or remote entry already owns the id. */
export class ConflictError extends Data.TaggedError("ConflictError")<{ readonly message: string }> {}

/** A pinned repository file written to the user catalog. */
export interface Added {
  readonly entry: Entry
  readonly path: string
  readonly model: Spec
  readonly replaced: boolean
}

/**
 * AddFromHub pins one repository file as a user catalog entry, with the feed's marks when its
 * annotation matches the revision. It refuses ids a built-in or remote entry owns and replaces a
 * user entry with the same id.
 */
export const addFromHub = Effect.fn("hub.addFromHub")(function* (
  c: Client,
  cat: Catalog,
  repo: string,
  selector: string,
  modelId: string
) {
  const conflict = (id: string) => {
    const owner = catalogOwner(cat, id)
    if (owner !== "" && owner !== "user") {
      return Effect.fail(
        new ConflictError({ message: `${goQuote(id)} is already a ${owner} catalog model. Choose another id.` })
      )
    }
    return Effect.succeed(owner === "user")
  }
  if (modelId !== "") yield* conflict(modelId)
  const info = yield* c.modelInfo(repo)
  const e = yield* Effect.fromResult(generateEntry(cat, info, { repo, selector }, modelId))
  const replaced = yield* conflict(e.modelId)
  let spec = e.spec
  const first = e.weights[0]
  if (first !== undefined) {
    const found = annotationForFile(cat, info.id, info.sha, first.path)
    if (found !== undefined && found.match) spec = withFeedMarks(spec, found.annotation.unsupportedCapabilities)
  }
  const written = yield* writeUserEntry(c.root, spec)
  return { entry: e, path: written.path, model: written.spec, replaced } satisfies Added
})
