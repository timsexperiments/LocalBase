// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What this build says it is. A release build is stamped with `bun build --define`. */
import pkg from "../../package.json" with { type: "json" }

declare const LOCALBASE_BUILD_VERSION: string | undefined
declare const LOCALBASE_BUILD_COMMIT: string | undefined
declare const LOCALBASE_BUILD_DATE: string | undefined

/** The release number: the stamped one, else package.json's. */
export const Version: string =
  typeof LOCALBASE_BUILD_VERSION === "string" && LOCALBASE_BUILD_VERSION !== "" ? LOCALBASE_BUILD_VERSION : pkg.version

const stampedCommit = typeof LOCALBASE_BUILD_COMMIT === "string" ? LOCALBASE_BUILD_COMMIT : ""
const stampedDate = typeof LOCALBASE_BUILD_DATE === "string" ? LOCALBASE_BUILD_DATE : ""

/** This binary's identity, in the order it is printed as JSON. */
export interface Build {
  readonly version: string
  readonly commit: string
  readonly date: string
  /** Such as `bun1.4.2`. */
  readonly runtime: string
}

export const get = (): Build => ({
  version: Version,
  commit: stampedCommit || "unknown",
  date: stampedDate || "unknown",
  runtime: `bun${Bun.version}`
})

/** One line for people: "0.2.0 (commit 0123456789ab, 2026-11-02T10:00:00Z, bun1.4.2)". */
export const format = (b: Build): string => `${b.version} (commit ${b.commit.slice(0, 12)}, ${b.date}, ${b.runtime})`

/** Only a release stamps its commit. */
export const releaseBuild = (): boolean => stampedCommit !== ""
