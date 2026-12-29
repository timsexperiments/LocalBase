// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a restore would do, shown before anything is asked. */
import type { Grant } from "./grants.ts"
import type { IssuerLine, Manifest, Unbound } from "./manifest.ts"
import type { OwnSetting } from "./ownSettings.ts"
import type { PutBack } from "../secrets/putback.ts"
import type { CatalogEntry, DownloadCredential } from "./reports.ts"
import type { SignIn } from "./signin.ts"

/** One custom backend's whole command line: the program can be a shell. */
export interface Program {
  readonly backend: string
  readonly command: ReadonlyArray<string>
  readonly exists: boolean
}

/** An imported model that reads a local path or a direct URL. */
export interface ModelSource {
  readonly model: string
  readonly kind: string
  readonly where: string
}

/** One setting that changes exposure or where data goes. */
export interface Setting {
  readonly name: string
  readonly value: string
}

/**
 * What an API key count means. Most of a long-lived root's keys can be revoked, and "68 keys" alone reads
 * as 68 that work.
 */
export interface KeyCounts {
  total: number
  active: number
  revoked: number
  expired: number
}

/**
 * One API key a restore treats as something other than the same, named by the id that identifies it and
 * the name a person gave it. It holds nothing of the secret.
 */
export interface KeyChange {
  readonly id: string
  readonly name: string
  readonly why: string
}

/** What a restore would do. It is shown before anything is asked. */
export interface PersonKept {
  readonly email: string
  readonly status: string
  readonly roles: ReadonlyArray<string>
  /** Roles they have on that root and the backup doesn't hold, so they lose them. */
  readonly missing: ReadonlyArray<string>
}

export interface Report {
  readonly target: string
  readonly newRoot: boolean
  readonly manifest: Manifest
  /** The backup opened with a password. */
  encrypted: boolean
  /** What the file holds, read from what it holds: its manifest's own list isn't believed. */
  secrets: ReadonlyArray<string>
  /** Held and left off the manifest's own list. */
  secretsUnlisted: Array<string>
  /** What the file says was left out, each with a command this version built, or none. */
  putBack: Array<PutBack>
  /** The catalog.d entries this root's catalog will trust as its own, by id. */
  catalog: Array<CatalogEntry>
  /** The download credentials in it and where each will be sent, by id. Header names only. */
  downloadCredentials: Array<DownloadCredential>
  rules: Array<string>
  programs: Array<Program>
  modelSources: Array<ModelSource>
  settings: Array<Setting>
  /** What the root does by itself, set against the root being replaced. */
  ownSettings: Array<OwnSetting>
  signInProviders: Array<string>
  signIn: SignIn | undefined
  grants: Array<Grant>
  /** The roles this root has and the backup doesn't. */
  rolesGone: Array<Grant>
  keys: KeyCounts
  users: number
  ports: Array<number>
  /** Who a provider's bindings cover, by issuer, and those that name no provider. */
  issuers: ReadonlyArray<IssuerLine>
  unbound: Unbound
  unboundNote: string
  /** With a root being replaced, what the backup would bring back. */
  returningBindings: ReadonlyArray<IssuerLine>
  revocationsKept: number
  /** Changed on the root being replaced, and stay as they are there. */
  keysKept: Array<KeyChange>
  /** Active in the backup and not on that root, and stay out. */
  keysLeftOut: Array<KeyChange>
  /** Those a person named, to take the backup's version of. */
  keysBroughtBack: Array<KeyChange>
  /** Active on that root and not in the backup, and stop working. */
  keysLost: Array<KeyChange>
  /** What would work, when there's no root's keys to set them against. */
  keysActive: Array<KeyChange>
  /** Can do more than make requests, have no root's keys to set them against, and stay out. */
  keysHeldBack: Array<KeyChange>
  returningUsers: number
  /** A user the target has removed or disabled stays that way, as a revoked key does. */
  userStatusesKept: number
  usersGoingBackToAnOlderStatus: number
  /** Removed and invited again on the target since the backup, so the target's record of them stays. */
  peopleInvitedAgain: Array<PersonKept>
  /**
   * Cautions keep their letters because they hold this person's own path, often as a command to copy. So
   * a caution mustn't quote the file: what the file says goes in a field of its own.
   */
  cautions: Array<string>
}

export const emptyReport = (target: string, newRoot: boolean, manifest: Manifest): Report => ({
  target,
  newRoot,
  manifest,
  encrypted: false,
  secrets: [],
  secretsUnlisted: [],
  putBack: [],
  catalog: [],
  downloadCredentials: [],
  rules: [],
  programs: [],
  modelSources: [],
  settings: [],
  ownSettings: [],
  signInProviders: [],
  signIn: undefined,
  grants: [],
  rolesGone: [],
  keys: { total: 0, active: 0, revoked: 0, expired: 0 },
  users: 0,
  ports: [],
  issuers: [],
  unbound: { Emails: 0, Domains: 0, Invitations: 0 },
  unboundNote: "",
  returningBindings: [],
  revocationsKept: 0,
  keysKept: [],
  keysLeftOut: [],
  keysBroughtBack: [],
  keysLost: [],
  keysActive: [],
  keysHeldBack: [],
  returningUsers: 0,
  userStatusesKept: 0,
  usersGoingBackToAnOlderStatus: 0,
  peopleInvitedAgain: [],
  cautions: []
})

/**
 * The manifest as a report shows it, --json included: without the commands the file gives for its removed
 * secrets. Anything reading the report couldn't tell those from ours, and putBack carries the checked ones.
 */
export const manifestToShow = (m: Manifest): Manifest => ({
  ...m,
  secretsRemoved: m.secretsRemoved.map((r) => ({ ...r, restore: "" }))
})
