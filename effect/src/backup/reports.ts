// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a restore says about a backup's catalog entries and download credentials
 * (internal/backup/catalog_report.go and profiles_report.go).
 */
import { Effect } from "effect"
import { type Profiles, validate as validateProfile } from "../acquire/profiles.ts"
import { builtInCatalog, type Catalog } from "../catalog/catalog.ts"
import { downloadUrl } from "../catalog/download.ts"
import { refuse } from "./errors.ts"
import { bounded } from "./putback.ts"

/**
 * CatalogEntry is an entry of a backup's catalog.d. A root's catalog trusts those as the person's own, so a
 * restore says what each adds or changes, and where it downloads from, before anything is changed.
 */
export interface CatalogEntry {
  readonly model: string
  readonly new: boolean
  /** The top-level fields it changes of the built-in entry. */
  readonly changes: ReadonlyArray<string>
  readonly source: string
  readonly revision: string
  /** The built-in entry's, when a patch changes either. */
  readonly wasSource: string
  readonly wasRevision: string
  /** It changes where something downloads from: it's new, or it patches its source, revision or files. */
  readonly changesDownloads: boolean
  readonly files: ReadonlyArray<FileSource>
}

/** A file that downloads from somewhere other than its entry's own source would put it. */
export interface FileSource {
  readonly file: string
  readonly from: string
}

/** What decides where a model downloads from. */
const DOWNLOAD_FIELDS = ["source", "repositoryRevision", "artifacts"]

/**
 * catalogEntries lists what a staged catalog.d adds or changes: those that change where something downloads
 * from first, by id, then the rest, by id. A patch that changes nothing is left out. A file's address is the
 * installer's own, so the report can't say one place while it fetches from another.
 */
export const catalogEntries = (cat: Catalog): Array<CatalogEntry> => {
  const builtIn = builtInCatalog()
  const out: Array<CatalogEntry> = []
  for (const s of cat.models) {
    if (s.tier !== "user") continue
    const isNew = s.origin === "user"
    let changes: ReadonlyArray<string> = []
    let wasSource = ""
    let wasRevision = ""
    if (!isNew) {
      if (s.patchedFields.length === 0) continue
      changes = [...s.patchedFields]
      const was = builtIn.byId(s.modelId)
      if (was !== undefined && (s.patchedFields.includes("source") || s.patchedFields.includes("repositoryRevision"))) {
        wasSource = bounded(was.source, 300)
        wasRevision = bounded(was.repositoryRevision, 80)
      }
    }
    const downloads = isNew || DOWNLOAD_FIELDS.some((f) => s.patchedFields.includes(f))
    const files: Array<FileSource> = []
    if (isNew || s.patchedFields.includes("artifacts")) {
      for (const a of s.artifacts) {
        const { source: _, ...plain } = a
        const got = downloadUrl(s, a)
        if (got !== downloadUrl(s, plain)) files.push({ file: bounded(a.filename, 120), from: bounded(got, 300) })
      }
    }
    out.push({
      model: bounded(s.modelId, 120),
      new: isNew,
      changes,
      source: bounded(s.source, 300),
      revision: bounded(s.repositoryRevision, 80),
      wasSource,
      wasRevision,
      changesDownloads: downloads,
      files
    })
  }
  orderCatalogEntries(out)
  return out
}

const byBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b))

/**
 * Puts those that change where something downloads from first, then the rest, each by id. The file chooses
 * the ids, so harmless entries sorting first can't push the one that matters out of a list that's cut short.
 */
export const orderCatalogEntries = (entries: Array<CatalogEntry>): void => {
  entries.sort((a, b) =>
    a.changesDownloads !== b.changesDownloads ? (a.changesDownloads ? -1 : 1) : byBytes(a.model, b.model)
  )
}

/**
 * A download profile a backup holds: where its headers will be sent. It never holds a value. The huggingface
 * profile also sends the Hugging Face token to its origins.
 */
export interface DownloadCredential {
  readonly id: string
  readonly headers: ReadonlyArray<string>
  readonly origins: ReadonlyArray<string>
}

/**
 * Checks each profile as auth-profiles add does, and says where each will be sent. A file written by hand
 * can hold what that command would refuse, and the downloader trusts what it reads.
 */
export const downloadCredentials = (ps: Profiles) =>
  Effect.gen(function* () {
    const out: Array<DownloadCredential> = []
    for (const p of ps.profiles) {
      yield* validateProfile(p).pipe(
        Effect.mapError((e) => refuse("The download credentials in this backup are not valid: %v", e))
      )
      out.push({ id: p.id, headers: Object.keys(p.headers).sort(byBytes), origins: [...p.origins] })
    }
    return out.sort((a, b) => byBytes(a.id, b.id))
  })
