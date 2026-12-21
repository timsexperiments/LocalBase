// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The records an import is planned and reported in (internal/acquire's Plan, PlannedFile, Warning, Progress). */
import type { Effect } from "effect"
import { createHash } from "node:crypto"
import { join } from "node:path"
import * as J from "../models/gojson.ts"
import { type Source, sourceCodec, type Variant, variant, variantCodec } from "../models/model.ts"
import type { Profile } from "./profiles.ts"

/** Warning codes shown before a download. */
export const WARN_CUSTOM_SOURCE = "custom-source"
export const WARN_INSECURE_HTTP = "insecure-http"
export const WARN_LOCAL_FILE = "local-file"
export const WARN_UNKNOWN_SIZE = "unknown-size"

/** The spec's text for unverified sources. */
export const CUSTOM_SOURCE_WARNING =
  "This file comes from a custom source that LocalBase has not verified. Only download files you trust. " +
  "A successful download does not guarantee the model is safe or compatible."

/** Shown for plain HTTP. */
export const INSECURE_HTTP_WARNING =
  "This address uses plain HTTP. The file and any headers you send can be read or changed in transit."

/** Shown to the person importing. */
export interface Warning {
  readonly code: string
  readonly text: string
}

/** One file to fetch. */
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
  /** Stand in for install.freeBytes and the free-space interval (tests). */
  available: Available | undefined
  checkEvery: number
}

/** A Plan with Go's zero values for what is not given. */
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

/** A PlannedFile with Go's zero values for what is not given. */
export const plannedFile = (f: Partial<PlannedFile> = {}): PlannedFile => ({
  filename: "",
  role: "",
  required: false,
  sizeBytes: 0,
  sha256: "",
  hashTrust: "",
  source: sourceCodec.zero(),
  fetchUrl: "",
  local: "",
  ...f
})

const warningCodec: J.Codec<Warning> = J.struct<Warning>("Warning", "acquire.Warning", {
  code: J.field(J.string),
  text: J.field(J.string)
})

type ShownFile = Pick<PlannedFile, "filename" | "role" | "required" | "sizeBytes" | "sha256" | "hashTrust" | "source">

const plannedFileCodec: J.Codec<ShownFile> = J.struct<ShownFile>("PlannedFile", "acquire.PlannedFile", {
  filename: J.field(J.string),
  role: J.field(J.string),
  required: J.field(J.bool),
  sizeBytes: J.field(J.int("int64")),
  sha256: J.field(J.string, true),
  hashTrust: J.field(J.string, true),
  source: J.field(sourceCodec)
})

/** A slice Go only ever leaves nil when it is empty: written as null. */
const nilWhenEmpty = <A>(c: J.Codec<ReadonlyArray<A>>): J.Codec<ReadonlyArray<A>> => ({
  ...c,
  encode: (a) => (a.length === 0 ? { t: "null" } : c.encode(a))
})

type ShownPlan = Omit<
  Plan,
  | "warnings"
  | "files"
  | "choices"
  | "profile"
  | "hfToken"
  | "hfOrigins"
  | "allowPrivate"
  | "onHost"
  | "available"
  | "checkEvery"
  | "maxUnknownBytes"
> & {
  readonly warnings: ReadonlyArray<Warning>
  readonly files: ReadonlyArray<ShownFile>
  readonly choices: ReadonlyArray<string>
}

const planCodec: J.Codec<ShownPlan> = J.struct<ShownPlan>("Plan", "acquire.Plan", {
  id: J.field(J.string),
  name: J.field(J.string),
  kind: J.field(J.string),
  origin: J.field(J.string),
  display: J.field(J.string),
  revision: J.field(J.string, true),
  custom: J.field(J.bool),
  task: J.field(J.string, true),
  license: J.field(J.string, true),
  warnings: J.field(J.slice(warningCodec)),
  files: J.field(nilWhenEmpty(J.slice(plannedFileCodec))),
  totalBytes: J.field(J.int("int64")),
  sizeKnown: J.field(J.bool),
  choices: J.field(J.slice(J.string), true),
  preview: J.field(variantCodec)
})

/** The plan as json.Marshal writes it: what is shown, never a credential or the URL to fetch. */
export const planJson = (p: Plan): J.JValue => planCodec.encode(p)

/** {@link planJson} as text. */
export const marshalPlan = (p: Plan): string => J.marshal(p, planCodec)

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

/** A Progress with Go's zero values for what is not given. */
export const progress = (p: Partial<Progress> & Pick<Progress, "phase">): Progress => ({
  file: "",
  done: 0,
  total: 0,
  note: "",
  ...p
})

const progressCodec: J.Codec<Progress> = J.struct<Progress>("Progress", "acquire.Progress", {
  phase: J.field(J.string),
  file: J.field(J.string, true),
  done: J.field(J.int("int64")),
  total: J.field(J.int("int64")),
  note: J.field(J.string, true)
})

/** A Progress as json.Marshal writes it. */
export const marshalProgress = (p: Progress): string => J.marshal(p, progressCodec)

/** Where an imported model's files live. */
export const importedDir = (rootDir: string, id: string): string => join(rootDir, "models", "imported", id)

/** Where a plan's files are downloaded before they are published. */
export const stagingDir = (rootDir: string, p: Plan): string => {
  const sum = createHash("sha256").update(`${p.kind}\0${p.display}\0${p.id}`).digest("hex")
  return join(rootDir, "models", ".staging", `${p.id}-${sum.slice(0, 12)}`)
}
