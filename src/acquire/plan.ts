// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The records an import is planned and reported in. */
import { Effect } from "effect"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { type Source, source, sourceValue, type Variant, variant, variantValue } from "../models/model.ts"
import { badName } from "../shared/fileName.ts"
import { marshal, omitEmpty } from "../shared/json.ts"
import { quoted } from "../termsafe/termsafe.ts"
import { AcquireError, type Profile } from "./profiles.ts"

/** Warning codes shown before a download. */
export const WARN_CUSTOM_SOURCE = "custom-source"
export const WARN_INSECURE_HTTP = "insecure-http"
export const WARN_LOCAL_FILE = "local-file"
export const WARN_UNKNOWN_SIZE = "unknown-size"

/** What a person confirms before an unverified source is contacted. */
export const CUSTOM_SOURCE_WARNING =
  "This file comes from a custom source that LocalBase has not verified. Only download files you trust. " +
  "A successful download does not guarantee the model is safe or compatible."

export const INSECURE_HTTP_WARNING =
  "This address uses plain HTTP. The file and any headers you send can be read or changed in transit."

export interface Warning {
  readonly code: string
  readonly text: string
}

export interface PlannedFile {
  filename: string
  role: string
  required: boolean
  /** 0 = unknown */
  sizeBytes: number
  sha256: string
  hashTrust: string
  source: Source
  /** with its query intact; never shown */
  fetchUrl: string
  /** local source path */
  local: string
}

/** The free space at a directory (tests: a fixed answer, or a failure). */
export type Available = (dir: string) => Effect.Effect<number, unknown>

/** A resolved source, shown before downloading. */
export interface Plan {
  id: string
  name: string
  /** huggingface | url | local */
  kind: string
  origin: string
  /** redacted source for display */
  display: string
  revision: string
  custom: boolean
  task: string
  license: string
  warnings: Array<Warning>
  files: Array<PlannedFile>
  totalBytes: number
  sizeKnown: boolean
  /** The weight files to pick from when the repository has several and none was named. */
  choices: Array<string>
  /**
   * The facts known before downloading (pinned upstream metadata, or a local file's header), for a
   * backend recommendation in the import form. Downloaded files are inspected again.
   */
  preview: Variant
  /** Bounds a file whose source does not say how big it is, when this root sets its own limit (0: the default). */
  maxUnknownBytes: number
  // Not shown: what the download needs.
  profile: Profile | undefined
  hfToken: string
  hfOrigins: ReadonlyArray<string>
  allowPrivate: boolean
  onHost: boolean
  /** Tests: stand in for freeBytes and FREE_SPACE_EVERY. */
  available: Available | undefined
  checkEvery: number
}

/** A Plan with empty values for what is not given. */
export const plan = (p: Partial<Plan> = {}): Plan => ({
  id: "",
  name: "",
  kind: "",
  origin: "",
  display: "",
  revision: "",
  custom: false,
  task: "",
  license: "",
  warnings: [],
  files: [],
  totalBytes: 0,
  sizeKnown: false,
  choices: [],
  preview: variant(),
  maxUnknownBytes: 0,
  profile: undefined,
  hfToken: "",
  hfOrigins: [],
  allowPrivate: false,
  onHost: false,
  available: undefined,
  checkEvery: 0,
  ...p
})

/** A PlannedFile with empty values for what is not given. */
export const plannedFile = (f: Partial<PlannedFile> = {}): PlannedFile => ({
  filename: "",
  role: "",
  required: false,
  sizeBytes: 0,
  sha256: "",
  hashTrust: "",
  source: source(),
  fetchUrl: "",
  local: "",
  ...f
})

/**
 * Refuses a plan with a file whose name could be a path, or two that a disk may take for one. A plan is
 * checked when it is made, and again before its names are used.
 */
export const checkNames = (p: Plan): Effect.Effect<void, AcquireError> => {
  const bad = badName(p.files.map((f) => f.filename))
  if (bad === undefined) return Effect.void
  const message = `this has a file named ${quoted(bad)}, which LocalBase can't save safely: the name isn't a plain file name, or another file here has the same one`
  return Effect.fail(new AcquireError({ message }))
}

/** The plan as a JSON value: what is shown, never a credential or the URL to fetch. */
export const planValue = (p: Plan) =>
  omitEmpty(
    {
      id: p.id,
      name: p.name,
      kind: p.kind,
      origin: p.origin,
      display: p.display,
      revision: p.revision,
      custom: p.custom,
      task: p.task,
      license: p.license,
      warnings: p.warnings,
      files: p.files.map(({ filename, role, required, sizeBytes, sha256, hashTrust, source }) =>
        omitEmpty(
          { filename, role, required, sizeBytes, sha256, hashTrust, source: sourceValue(source) },
          "sha256",
          "hashTrust"
        )
      ),
      totalBytes: p.totalBytes,
      sizeKnown: p.sizeKnown,
      choices: p.choices,
      preview: variantValue(p.preview)
    },
    "revision",
    "task",
    "license",
    "choices"
  )

export const marshalPlan = (p: Plan): string => marshal(planValue(p))

/** Reports a transfer. It names files only, never URLs or headers. */
export interface Progress {
  /** download | verify | inspect | publish | done */
  readonly phase: string
  readonly file: string
  readonly done: number
  /** 0 = unknown */
  readonly total: number
  /** Something a person should be told, once: a phase's progress lines say nothing else. */
  readonly note: string
}

export type ReportProgress = (p: Progress) => Effect.Effect<void>

/** A Progress with empty values for what is not given. */
export const progress = (p: Partial<Progress> & Pick<Progress, "phase">): Progress => ({
  file: "",
  done: 0,
  total: 0,
  note: "",
  ...p
})

export const marshalProgress = (p: Progress): string => marshal(omitEmpty(p, "file", "note"))

/** Where an imported model's files live. */
export const importedDir = (rootDir: string, id: string): string => join(rootDir, "models", "imported", id)

/** Where a plan's files are downloaded before they are published. */
export const stagingDir = (rootDir: string, p: Plan): string => {
  const sum = createHash("sha256").update(`${p.kind}\0${p.display}\0${p.id}`).digest("hex")
  return join(rootDir, "models", ".staging", `${p.id}-${sum.slice(0, 12)}`)
}
