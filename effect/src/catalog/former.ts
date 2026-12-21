// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Former built-in entries (internal/catalog/former.go, TS src/catalog/former, #368): models earlier
 * releases shipped in the built-in catalog. They are not offered for browsing or new installs. An
 * install that has one (its primary file on disk, or its id in the model settings) gets the shipped
 * spec written to catalog.d as a user entry ({@link adoptFormerEntries}), so it keeps its id, files
 * and checksums.
 */
import { Effect, Result } from "effect"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { warnRefusedWrite, writePrivateChecked } from "../safefile/safefile.ts"
import { compareBytes } from "../structuredoutput/gojson.ts"
import { formerEntriesRaw } from "./builtin.ts"
import {
  decodeStrict,
  LAUNCH_SHAPED,
  marshalSpecField,
  primary,
  qualified,
  type Spec,
  type SpecFields
} from "./spec.ts"
import { userEntryPath } from "./user.ts"

type JsonObject = { readonly [k: string]: unknown }
const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v)

interface FormerEntry {
  /** The shipped data, unchanged. */
  readonly data: JsonObject
  readonly spec: Spec
}

let formerCache: ReadonlyArray<FormerEntry> | undefined

const formerEntries = (): ReadonlyArray<FormerEntry> => {
  formerCache ??= formerEntriesRaw().flatMap((data) => {
    const decoded = decodeStrict(data)
    // The shipped data always decodes; the tests hold it to that.
    if (Result.isFailure(decoded)) return []
    return [{ data, spec: { ...decoded.success, trust: "qualified", origin: "built-in", tier: "built-in" } }]
  })
  return formerCache
}

/** The shipped data of a former entry, unchanged (tests). */
export const formerData = (modelId: string): JsonObject | undefined =>
  formerEntries().find((e) => e.spec.modelId === modelId)?.data

/** The spec an earlier release shipped for modelId, or undefined (TS formerCatalogEntry). */
export const formerEntry = (modelId: string): Spec | undefined =>
  formerEntries().find((e) => e.spec.modelId === modelId)?.spec

/** Every former built-in id. */
export const formerIds = (): Array<string> => formerEntries().map((e) => e.spec.modelId)

/** Opens the notes of a kept former entry (TS FORMER_ENTRY_HINT). */
export const FORMER_ENTRY_HINT = "No longer in the LocalBase catalog; kept from an earlier release."

/**
 * `<root>/catalog.d/.former-built-ins`: ids already kept as user entries, one per line. An id listed
 * there is never written again, so removing the user entry sticks.
 */
export const formerAdoptionLogPath = (rootDir: string) => join(rootDir, "catalog.d", ".former-built-ins")

const readAdoptionLog = (rootDir: string): Set<string> => {
  try {
    const text = fs.readFileSync(formerAdoptionLogPath(rootDir), "utf8")
    return new Set(
      text
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l !== "")
    )
  } catch {
    return new Set()
  }
}

/** The file written for a kept entry: the shipped data with the hint in front of its notes. */
const formerUserEntry = (data: JsonObject): Record<string, unknown> => {
  const notes = data["notes"]
  return {
    ...data,
    notes: typeof notes === "string" && notes !== "" ? `${FORMER_ENTRY_HINT} ${notes}` : FORMER_ENTRY_HINT
  }
}

/**
 * The patch a user file at path applies to modelId, or undefined when the file is a complete spec
 * of its own (or about another model) and must be left alone (TS userPatchAt).
 */
const userPatchAt = (path: string, modelId: string): JsonObject | undefined => {
  let text: string
  try {
    text = fs.readFileSync(path, "utf8")
  } catch {
    return undefined
  }
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isObject(v) || v["modelId"] !== modelId) return undefined
  if (Result.isSuccess(decodeStrict(v))) return undefined
  return v
}

/** The entry's primary file is on disk. */
const formerInstalled = (rootDir: string, s: Spec): boolean => {
  const p = primary(s)
  return p !== undefined && fs.existsSync(join(rootDir, "models", s.kind, p.filename))
}

const statExists = (path: string) => {
  try {
    fs.statSync(path)
    return true
  } catch {
    return false
  }
}

/**
 * Keeps installed or referenced former entries working after an upgrade that dropped them (TS
 * adoptFormerCatalogEntries). Each former entry whose primary file is under
 * `<root>/models/<kind>/`, or whose id is in referenced, is written to `catalog.d/<modelId>.json`; a
 * patch the user kept at that path is applied on top. Ids a complete user file already provides,
 * and ids kept once before, are skipped. Errors leave the entries out. Succeeds with the ids
 * written.
 */
export const adoptFormerEntries = Effect.fn("catalog.adoptFormerEntries")(function* (
  rootDir: string,
  referenced: ReadonlyArray<string>
) {
  const written: Array<string> = []
  let adopted: Set<string> | undefined
  for (const e of formerEntries()) {
    const id = e.spec.modelId
    if (!referenced.includes(id) && !formerInstalled(rootDir, e.spec)) continue
    const path = userEntryPath(rootDir, id)
    if (Result.isFailure(path)) return written
    let patch: JsonObject | undefined
    if (statExists(path.success)) {
      patch = userPatchAt(path.success, id)
      if (patch === undefined) continue
    }
    adopted ??= readAdoptionLog(rootDir)
    if (adopted.has(id)) continue
    const spec = { ...formerUserEntry(e.data), ...patch }
    const made = yield* Effect.result(
      Effect.try({
        try: () => fs.mkdirSync(dirname(path.success), { recursive: true, mode: 0o700 }),
        catch: (err) => err
      })
    )
    if (Result.isFailure(made)) return written
    const wrote = yield* Effect.result(writePrivateChecked(path.success, JSON.stringify(spec, null, 2) + "\n"))
    if (Result.isFailure(wrote)) {
      // This runs while the catalog loads; the refusal is logged so a planted link can be found.
      yield* warnRefusedWrite(wrote.failure)
      return written
    }
    adopted.add(id)
    written.push(id)
  }
  if (written.length > 0 && adopted !== undefined) {
    const ids = [...adopted].sort(compareBytes)
    const logged = yield* Effect.result(writePrivateChecked(formerAdoptionLogPath(rootDir), ids.join("\n") + "\n"))
    if (Result.isFailure(logged)) yield* warnRefusedWrite(logged.failure)
  }
  return written
})

/** The former entries among ids that known lacks (TS missingFormerModelIds). */
export const missingFormerIds = (ids: ReadonlyArray<string>, known: (id: string) => boolean): Array<string> => {
  const out: Array<string> = []
  for (const id of ids) {
    if (id === "" || out.includes(id)) continue
    if (formerEntry(id) !== undefined && !known(id)) out.push(id)
  }
  return out
}

/**
 * Checked-in memory records apply to qualified entries, and to a former entry kept as a user entry
 * while every launch-shaped field matches what was measured (TS usesReferenceMeasurements).
 */
export const usesReferenceMeasurements = (s: Spec): boolean => {
  if (qualified(s)) return true
  const former = formerEntry(s.modelId)
  if (former === undefined) return false
  return [...LAUNCH_SHAPED].every((k) => sameField(former, s, k))
}

const sameField = (a: SpecFields, b: SpecFields, k: string) => marshalSpecField(a, k) === marshalSpecField(b, k)
