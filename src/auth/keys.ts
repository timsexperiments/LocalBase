// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** API keys as the command line and the gateway show them. */
import { COMPUTER, type KeyMaker, type KeyMakers } from "../store/keyMakers.ts"
import type { APIKey } from "../store/keys.ts"
import { canonical, isPermission, type Principal } from "./auth.ts"

/** Who p is, as the maker of a key. A sign-in from the computer itself is not a person's. */
export const makerOf = (p: Principal): KeyMaker => {
  if (p.kind === "api-key") return { ...COMPUTER, kind: "api-key", keyId: p.id }
  if (p.kind === "environment") return { ...COMPUTER, kind: "environment" }
  if (p.identity === undefined) return COMPUTER
  const { issuer, subject, verifiedEmail } = p.identity
  return { kind: "person", keyId: "", issuer, subject, email: verifiedEmail }
}

/** An address only for someone who may see people. */
const makerValue = (m: KeyMaker, seesPeople: boolean): Record<string, unknown> => ({
  kind: m.kind,
  ...(m.keyId !== "" ? { keyId: m.keyId } : {}),
  ...(seesPeople && m.kind === "person"
    ? { ...(m.email !== "" ? { email: m.email } : {}), issuer: m.issuer, subject: m.subject }
    : {})
})

/** A key's metadata, never its hash. Makers are left out when none are recorded. */
export const publicKey = (k: APIKey, by: KeyMakers = {}, seesPeople = false): Record<string, unknown> => {
  const m: Record<string, unknown> = { createdAt: k.createdAt }
  if (by.made !== undefined) m["createdBy"] = makerValue(by.made, seesPeople)
  if (k.expiresAt !== undefined) m["expiresAt"] = k.expiresAt
  m["id"] = k.id
  m["lastRotatedAt"] = k.lastRotatedAt
  m["name"] = k.name
  m["prefix"] = k.prefix
  if (k.revokedAt !== undefined) m["revokedAt"] = k.revokedAt
  if (by.rotated !== undefined) m["rotatedBy"] = makerValue(by.rotated, seesPeople)
  m["scopes"] = k.scopes
  return m
}

/** scopes in canonical order, or undefined when one isn't a permission. */
export const validScopes = (scopes: ReadonlyArray<string>): Array<string> | undefined =>
  scopes.every(isPermission) ? canonical(scopes) : undefined
