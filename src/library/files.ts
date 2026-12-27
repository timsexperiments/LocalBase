// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What model management reads of the files under the root: a model file that must stay inside the root with
 * no link on its way, and the space left on the file system.
 */
import { Data, Result } from "effect"
import * as fs from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { Refused, refused } from "../shared/refusal.ts"

/** Any other failure of a management step (the store, the root lease, the file system). */
export class ManagementFailure extends Data.TaggedError("ManagementFailure")<{ readonly cause: unknown }> {
  override get message(): string {
    const c = this.cause
    return c instanceof Error ? c.message : String(c)
  }
}

/** A failure as a management step reports it: a rejection stays one, anything else is wrapped. */
export const asFailure = (e: unknown): Refused | ManagementFailure =>
  e instanceof Refused || e instanceof ManagementFailure ? e : new ManagementFailure({ cause: e })

export type Checked<A> = Result.Result<A, Refused | ManagementFailure>

const errnoOf = (e: unknown): string | undefined =>
  typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : undefined

/**
 * path's information, or undefined when it is missing. Every link below the canonical root is refused,
 * directory components included, and so is anything but a regular file at the end.
 */
export const safeFile = (rootDir: string, path: string): Checked<fs.Stats | undefined> => {
  let canonical: string
  try {
    canonical = fs.realpathSync(rootDir)
  } catch (e) {
    return Result.fail(new ManagementFailure({ cause: e }))
  }
  const suffix = relative(canonical, resolve(path))
  if (suffix === "" || suffix === "." || suffix === ".." || suffix.startsWith(".." + sep) || isAbsolute(suffix)) {
    return Result.fail(refused(409, "unsafe_path", "Artifact must remain inside the model root."))
  }
  const parts = suffix.split(sep)
  let current = canonical
  for (const [i, part] of parts.entries()) {
    current = join(current, part)
    let info: fs.Stats
    try {
      info = fs.lstatSync(current)
    } catch (e) {
      if (errnoOf(e) === "ENOENT") return Result.succeed(undefined)
      return Result.fail(new ManagementFailure({ cause: e }))
    }
    const last = i === parts.length - 1
    if (info.isSymbolicLink() || (!last && !info.isDirectory()) || (last && !info.isFile())) {
      return Result.fail(refused(409, "unsafe_path", "Artifact path contains a symlink or a non-file target."))
    }
    if (last) return Result.succeed(info)
  }
  return Result.succeed(undefined)
}

/** The space on a file system; undefined where it could not be read. */
export interface Storage {
  readonly availableBytes: number | undefined
  readonly totalBytes: number | undefined
}

/** The file system space at path or its nearest existing parent. */
export const storageAt = (path: string): Storage => {
  for (let current = path; ; current = dirname(current)) {
    try {
      const st = fs.statfsSync(current)
      return { availableBytes: st.bavail * st.bsize, totalBytes: st.blocks * st.bsize }
    } catch (e) {
      if (errnoOf(e) !== "ENOENT" || dirname(current) === current) {
        return { availableBytes: undefined, totalBytes: undefined }
      }
    }
  }
}

export const storageJson = (s: Storage) => ({
  availableBytes: s.availableBytes ?? null,
  totalBytes: s.totalBytes ?? null
})

export const SHA256_RE = /^[a-fA-F0-9]{64}$/
