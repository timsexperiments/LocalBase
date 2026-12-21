// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Where a model's files come from and what an install still needs (internal/catalog/download.go). */
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { parseUrl } from "./annotations.ts"
import { type Artifact, artifactSource, type SpecFields } from "./spec.ts"

const PATH_SEGMENT_SAFE = /^[A-Za-z0-9\-_.~$&+:=@]$/

/** url.PathEscape: a path segment with everything but unreserved characters and `$&+:=@` escaped. */
export const goPathEscape = (s: string): string => {
  let out = ""
  for (const ch of s) {
    if (PATH_SEGMENT_SAFE.test(ch)) {
      out += ch
      continue
    }
    for (const b of Buffer.from(ch, "utf8")) out += "%" + b.toString(16).toUpperCase().padStart(2, "0")
  }
  return out
}

/** Where an artifact downloads from. */
export const downloadUrl = (s: SpecFields, a: Artifact): string => {
  let repo = s.source
  let rev = s.repositoryRevision
  const src = artifactSource(a)
  if (src.repositoryUrl !== "") {
    repo = src.repositoryUrl
    rev = src.revision
  }
  const base = repo.endsWith("/") ? repo.slice(0, -1) : repo
  const path = a.sourcePath.replace(/^\/+/, "")
  const u = parseUrl(base)
  if (u !== undefined && u.host === "github.com") {
    return `https://raw.githubusercontent.com${u.path}/${rev}/${path.split("/").map(goPathEscape).join("/")}`
  }
  return `${base}/resolve/${rev}/${path}`
}

const sizeOf = (path: string): number | undefined => {
  try {
    return fs.statSync(path).size
  } catch {
    return undefined
  }
}

/** The disk an install still needs, crediting complete files and partial downloads. */
export const requiredBytes = Effect.fn("catalog.requiredBytes")(function* (s: SpecFields, dir: string) {
  return yield* Effect.sync(() => {
    let total = 0
    for (const a of s.artifacts) {
      const final = join(dir, a.filename)
      const size = sizeOf(final)
      if (size === a.expectedSizeBytes) continue
      let remaining = a.expectedSizeBytes
      const partial = sizeOf(final + ".partial")
      if (partial !== undefined) remaining = Math.max(0, remaining - partial)
      if (size !== undefined && size < a.expectedSizeBytes) remaining = Math.min(remaining, a.expectedSizeBytes - size)
      total += remaining
    }
    return total
  })
})

/** Whether every artifact is in dir at its expected size (no hashing), and the bytes found. */
export const installation = Effect.fn("catalog.installation")(function* (s: SpecFields, dir: string) {
  return yield* Effect.sync(() => {
    let complete = true
    let bytes = 0
    for (const a of s.artifacts) {
      let st: fs.Stats
      try {
        st = fs.statSync(join(dir, a.filename))
      } catch {
        complete = false
        continue
      }
      if (!st.isFile() || (a.expectedSizeBytes > 0 && st.size !== a.expectedSizeBytes)) {
        complete = false
        continue
      }
      bytes += st.size
    }
    return { complete, bytes }
  })
})
