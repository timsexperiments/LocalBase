// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What this build says it is (internal/version).
 *
 * The Go build stamps Version, Commit and Date with `-ldflags -X`, or reads what Go stamped from
 * version control. A Bun build is stamped with `bun build --define LOCALBASE_BUILD_VERSION='"…"'
 * --define LOCALBASE_BUILD_COMMIT='"…"' --define LOCALBASE_BUILD_DATE='"…"'` (and
 * `LOCALBASE_BUILD_MODIFIED='true'` for a dirty checkout); Bun stamps nothing from version control
 * itself, so an unstamped build says "unknown".
 */

// Replaced by `bun build --define`; absent otherwise.
declare const LOCALBASE_BUILD_VERSION: string | undefined
declare const LOCALBASE_BUILD_COMMIT: string | undefined
declare const LOCALBASE_BUILD_DATE: string | undefined
declare const LOCALBASE_BUILD_MODIFIED: boolean | undefined

/**
 * The release number: the stamped one, else the Go build's internal/version.Version, which is the
 * source of truth for it.
 */
export const Version: string =
  typeof LOCALBASE_BUILD_VERSION === "string" && LOCALBASE_BUILD_VERSION !== "" ? LOCALBASE_BUILD_VERSION : "0.2.0"

/** The commit a build was stamped with, or "". */
export const Commit: string = typeof LOCALBASE_BUILD_COMMIT === "string" ? LOCALBASE_BUILD_COMMIT : ""

/** The date a build was stamped with, or "". */
export const BuildDate: string = typeof LOCALBASE_BUILD_DATE === "string" ? LOCALBASE_BUILD_DATE : ""

/** What version control said, as Go's build info keys it: vcs.revision, vcs.time, vcs.modified. */
export type Vcs = Readonly<Record<string, string>>

const fromVcs = (): Vcs =>
  typeof LOCALBASE_BUILD_MODIFIED === "boolean" && LOCALBASE_BUILD_MODIFIED ? { "vcs.modified": "true" } : {}

/** This binary's identity. `goVersion` keeps Go's JSON name and holds the runtime: `bun1.4.2`. */
export interface Build {
  readonly version: string
  readonly commit: string
  readonly date: string
  readonly goVersion: string
  /** Built from a checkout with uncommitted changes. Left out of JSON when false, as Go does. */
  readonly modified?: true
}

export const runtimeVersion = (): string => `bun${Bun.version}`

/** A build from what was stamped, using version control's stamp for whatever was not. */
export const resolve = (version: string, commit: string, date: string, runtime: string, vcs: Vcs = {}): Build => {
  let c = commit
  let modified = false
  if (c === "") {
    c = vcs["vcs.revision"] ?? ""
    modified = vcs["vcs.modified"] === "true"
  }
  const d = date === "" ? (vcs["vcs.time"] ?? "") : date
  return {
    version,
    commit: c === "" ? "unknown" : c,
    date: d === "" ? "unknown" : d,
    goVersion: runtime,
    ...(modified ? { modified: true as const } : {})
  }
}

/** This build. */
export const get = (): Build => resolve(Version, Commit, BuildDate, runtimeVersion(), fromVcs())

/** One line for people: "0.2.0 (commit 0123456789ab, 2026-11-02T10:00:00Z, bun1.4.2)". */
export const format = (b: Build): string => {
  let commit = b.commit.length > 12 ? b.commit.slice(0, 12) : b.commit
  if (b.modified) commit += "+modified"
  return `${b.version} (commit ${commit}, ${b.date}, ${b.goVersion})`
}

/** releaseBuild for a stamped commit and version control's stamp. */
export const releaseBuildFor = (commit: string, vcs: Vcs = {}): boolean =>
  commit !== "" && !resolve(Version, commit, BuildDate, runtimeVersion(), vcs).modified

/**
 * A release stamps its commit. A plain build does not, and neither does a build from a checkout with
 * uncommitted changes.
 */
export const releaseBuild = (): boolean => releaseBuildFor(Commit, fromVcs())
