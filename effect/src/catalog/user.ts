// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** User catalog entries under `<root>/catalog.d/` (internal/catalog/user.go). */
import { Data, Effect, Result } from "effect"
import * as fs from "node:fs"
import { dirname, join, sep } from "node:path"
import { FileSystemError, writePrivateChecked } from "../safefile/safefile.ts"
import { goQuote } from "../termsafe/termsafe.ts"
import type { Catalog } from "./catalog.ts"
import { decodeStrict, type Spec } from "./spec.ts"

/** A model id that cannot name a file under catalog.d. */
export class UnsafeEntryNameError extends Data.TaggedError("UnsafeEntryNameError")<{ readonly name: string }> {
  override get message() {
    return `${goQuote(this.name)} is not a safe catalog file name`
  }
}

const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** `<root>/catalog.d/<modelId>.json` for a safe id. */
export const userEntryPath = (rootDir: string, modelId: string): Result.Result<string, UnsafeEntryNameError> => {
  const name = modelId + ".json"
  if (!SAFE_FILENAME_RE.test(name) || name.includes("..")) return Result.fail(new UnsafeEntryNameError({ name }))
  return Result.succeed(join(rootDir, "catalog.d", name))
}

/**
 * Writes a complete user entry atomically, as JSON with two-space indentation (TS
 * writeUserCatalogEntry). Succeeds with its path and the decoded spec.
 */
export const writeUserEntry = Effect.fn("catalog.writeUserEntry")(function* (
  rootDir: string,
  spec: { readonly [k: string]: unknown }
) {
  const decoded: Spec = yield* Effect.fromResult(decodeStrict(spec))
  const path = yield* Effect.fromResult(userEntryPath(rootDir, decoded.modelId))
  yield* Effect.try({
    try: () => fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 }),
    catch: (e) => FileSystemError.from(dirname(path), e)
  })
  yield* writePrivateChecked(path, JSON.stringify(spec, null, 2) + "\n")
  return { path, spec: decoded }
})

/** Deletes the user file that provides modelId; succeeds with its path ("" when no user file does). */
export const removeUserEntry = Effect.fn("catalog.removeUserEntry")(function* (
  rootDir: string,
  cat: Catalog,
  modelId: string
) {
  const dir = join(rootDir, "catalog.d")
  let path = ""
  const s = cat.byId(modelId)
  if (s !== undefined && s.tier === "user" && s.layerPath.startsWith(dir + sep)) path = s.layerPath
  if (path === "") {
    // A skipped (invalid) file named after the model can still be removed.
    const candidate = userEntryPath(rootDir, modelId)
    if (Result.isSuccess(candidate)) {
      try {
        if (fs.lstatSync(candidate.success).isFile()) path = candidate.success
      } catch {
        // missing: nothing to remove
      }
    }
  }
  if (path === "") return ""
  const target = path
  yield* Effect.try({ try: () => fs.rmSync(target), catch: (e) => FileSystemError.from(target, e) }).pipe(
    Effect.catchIf(
      (e) => e.code === "ENOENT",
      () => Effect.void
    )
  )
  return path
})
