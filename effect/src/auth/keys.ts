// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** API keys as the command line and the gateway show them (internal/auth/keys.go). */
import type { APIKey } from "../store/keys.ts"
import { canonical, isPermission } from "./auth.ts"

/** A key's metadata, never its hash, with its keys in the order Go writes a map's. */
export const publicKey = (k: APIKey): Record<string, unknown> => {
  const m: Record<string, unknown> = { createdAt: k.createdAt }
  if (k.expiresAt !== undefined) m["expiresAt"] = k.expiresAt
  m["id"] = k.id
  m["lastRotatedAt"] = k.lastRotatedAt
  m["name"] = k.name
  m["prefix"] = k.prefix
  if (k.revokedAt !== undefined) m["revokedAt"] = k.revokedAt
  m["scopes"] = k.scopes
  return m
}

/** scopes in canonical order, or undefined when one isn't a permission. */
export const validScopes = (scopes: ReadonlyArray<string>): Array<string> | undefined =>
  scopes.every(isPermission) ? canonical(scopes) : undefined
