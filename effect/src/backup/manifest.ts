// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A backup's manifest, as Go's encoding/json writes and reads it (internal/backup's Manifest, File,
 * NotIncluded, RemovedSecret and IssuerLine): its field names, nil lists as null, omitempty, and a
 * decoder that refuses a field it doesn't know.
 */
import * as J from "../models/gojson.ts"
import type { RemovedSecret } from "./secrets.ts"

/** Format is what this version writes and reads. */
export const FORMAT = "localbase.backup/v1"
/** A backup's file extension. */
export const EXTENSION = ".lbbackup"

/** One file in a backup, by its path in a root. */
export interface File {
  readonly path: string
  readonly size: number
  readonly sha256: string
}

/** Something a root holds that a backup leaves out, and why. */
export interface NotIncluded {
  readonly what: string
  readonly why: string
  readonly bytes: number
  readonly unknown: boolean
}

/** What one sign-in provider's bindings and invitations cover. */
export interface IssuerLine {
  readonly issuer: string
  readonly bindings: number
  readonly invitations: number
  /** The provider is configured. Otherwise these grant nothing until it is added back. */
  readonly active: boolean
}

/** auth.UnboundCount, as Go writes it: its field names have no tags. */
export interface Unbound {
  readonly Emails: number
  readonly Domains: number
  readonly Invitations: number
}

/** The first entry of a backup. Restore checks every file against it and believes nothing else it says. */
export interface Manifest {
  format: string
  createdAt: string
  version: string
  goSchema: number
  migrations: number
  /** included | excluded */
  secrets: string
  secretNames: ReadonlyArray<string>
  secretsRemoved: ReadonlyArray<RemovedSecret>
  files: ReadonlyArray<File>
  notIncluded: ReadonlyArray<NotIncluded>
  rowsLeftOut: ReadonlyArray<string>
  modelsToInstall: ReadonlyArray<string>
  issuers: ReadonlyArray<IssuerLine>
  unbound: Unbound
  restoreRules: ReadonlyArray<string>
}

const int = J.int("int")
const int64 = J.int("int64")
const strings = J.slice(J.string)

export const removedSecretCodec = J.struct<RemovedSecret>("RemovedSecret", "backup.RemovedSecret", {
  name: J.field(J.string),
  restore: J.field(J.string),
  kind: J.field(J.string, true),
  id: J.field(J.string, true),
  label: J.field(J.string, true),
  issuer: J.field(J.string, true),
  clientId: J.field(J.string, true),
  origins: J.field(strings, true),
  headers: J.field(strings, true)
})

export const fileCodec = J.struct<File>("File", "backup.File", {
  path: J.field(J.string),
  size: J.field(int64),
  sha256: J.field(J.string)
})

export const notIncludedCodec = J.struct<NotIncluded>("NotIncluded", "backup.NotIncluded", {
  what: J.field(J.string),
  why: J.field(J.string),
  bytes: J.field(int64),
  unknown: J.field(J.bool, true)
})

export const issuerLineCodec = J.struct<IssuerLine>("IssuerLine", "backup.IssuerLine", {
  issuer: J.field(J.string),
  bindings: J.field(int),
  invitations: J.field(int),
  active: J.field(J.bool)
})

const unboundCodec = J.struct<Unbound>("UnboundCount", "auth.UnboundCount", {
  Emails: J.field(int),
  Domains: J.field(int),
  Invitations: J.field(int)
})

export const manifestCodec = J.struct<Manifest>("Manifest", "backup.Manifest", {
  format: J.field(J.string),
  createdAt: J.field(J.string),
  version: J.field(J.string),
  goSchema: J.field(int),
  migrations: J.field(int),
  secrets: J.field(J.string),
  secretNames: J.field(strings),
  secretsRemoved: J.field(J.slice(removedSecretCodec)),
  files: J.field(J.slice(fileCodec)),
  notIncluded: J.field(J.slice(notIncludedCodec)),
  rowsLeftOut: J.field(strings),
  modelsToInstall: J.field(strings),
  issuers: J.field(J.slice(issuerLineCodec)),
  unbound: J.field(unboundCodec),
  restoreRules: J.field(strings)
})

/** A manifest with nothing in it. */
export const emptyManifest = (): Manifest => manifestCodec.zero()

/** json.MarshalIndent(m, "", "  "). */
export const marshalManifest = (m: Manifest): string => J.marshalIndent(m, manifestCodec)

/** json.Marshal(m), as a test that edits a manifest writes it back. */
export const marshalManifestCompact = (m: Manifest): string => J.marshal(m, manifestCodec)

/** json.NewDecoder with DisallowUnknownFields, as restore reads a manifest. */
export const decodeManifest = (raw: Uint8Array | string) =>
  J.decode(raw, manifestCodec, { disallowUnknownFields: true })

/** json.Unmarshal, without refusing unknown fields. */
export const unmarshalManifest = (raw: Uint8Array | string) => J.unmarshal(raw, manifestCodec)
