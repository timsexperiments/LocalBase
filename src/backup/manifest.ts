// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A backup's manifest, as JSON. A field the decoder doesn't know is refused. */
import { Schema, type Types } from "effect"
import { marshalIndent } from "../shared/json.ts"
import { flag, jsonReader, orEmpty, sparse, text, texts, whole } from "../shared/schema.ts"
import { RemovedSecretSchema } from "./secrets.ts"

/** Format is what this version writes and reads. */
export const FORMAT = "localbase.backup/v2"
/** A backup's file extension. */
export const EXTENSION = ".lbbackup"

const FileSchema = Schema.Struct({ path: text, size: whole, sha256: text })
/** One file in a backup, by its path in a root. */
export type File = typeof FileSchema.Type

const NotIncludedSchema = Schema.Struct({ what: text, why: text, bytes: whole, unknown: sparse(Schema.Boolean, false) })
/** Something a root holds that a backup leaves out, and why. */
export type NotIncluded = typeof NotIncludedSchema.Type

const IssuerLineSchema = Schema.Struct({
  issuer: text,
  bindings: whole,
  invitations: whole,
  /** The provider is configured. Otherwise these grant nothing until it is added back. */
  active: flag
})
/** What one sign-in provider's bindings and invitations cover. */
export type IssuerLine = typeof IssuerLineSchema.Type

const UnboundSchema = Schema.Struct({ Emails: whole, Domains: whole, Invitations: whole })
/** The counts of unbound bindings and invitations. */
export type Unbound = typeof UnboundSchema.Type

const ManifestSchema = Schema.Struct({
  format: text,
  createdAt: text,
  version: text,
  /** The database's schema version. */
  schema: whole,
  /** included | excluded */
  secrets: text,
  secretNames: texts,
  secretsRemoved: orEmpty(Schema.Array(RemovedSecretSchema), []),
  files: orEmpty(Schema.Array(FileSchema), []),
  notIncluded: orEmpty(Schema.Array(NotIncludedSchema), []),
  rowsLeftOut: texts,
  modelsToInstall: texts,
  issuers: orEmpty(Schema.Array(IssuerLineSchema), []),
  unbound: orEmpty(UnboundSchema, {}),
  restoreRules: texts
})
/** The first entry of a backup. Restore checks every file against it and believes nothing else it says. */
export type Manifest = Types.Mutable<typeof ManifestSchema.Type>

/** A manifest with nothing in it. */
export const emptyManifest = (): Manifest => ({ ...Schema.decodeSync(ManifestSchema)({}) })

/** A manifest as a JSON value, its empty optional fields left out. */
export const manifestValue = Schema.encodeSync(ManifestSchema)

export const marshalManifest = (m: Manifest): string => marshalIndent(manifestValue(m))

/** Reads a manifest, or says what is wrong with it. */
export const decodeManifest = jsonReader(ManifestSchema, { unknownKeys: "refuse" })
