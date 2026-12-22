// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Browser access configuration: `<root>/ui-access.json`, the TS browser-access-contract format
 * (internal/auth/access.go). GitHub OAuth registrations (dropped in Go, DESIGN §11) are kept in the
 * file so a rollback finds them, but they offer no sign-in.
 */
import { Data, Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { marshal } from "../lease/record.ts"
import { writePrivateChecked } from "../safefile/safefile.ts"
import { canonical, isPermission } from "./auth.ts"
import { decodeFields, decodeFirst, DecodeError, str } from "./decode.ts"
import { validIssuer, validOrigin } from "./urls.ts"
import { byteLen } from "./web.ts"
import { isObject } from "../shared/guards.ts"

/** The OIDC token endpoint authentication. */
export interface ClientAuth {
  /** none | client-secret-basic */
  kind: string
  clientSecret: string
}

/** One direct sign-in provider. */
export interface Registration {
  /** oidc | magic-link | github-oauth */
  kind: string
  id: string
  name: string
  issuer: string
  clientId: string
  clientAuthentication: ClientAuth | undefined
  /** github-oauth only. */
  clientSecret: string
  /** github-oauth: the registration as written, kept as it was. */
  raw?: unknown
}

/** A registration with only the fields given set. */
export const registration = (
  r: Partial<Registration> & { readonly kind: string; readonly id: string }
): Registration => ({
  name: "",
  issuer: "",
  clientId: "",
  clientAuthentication: undefined,
  clientSecret: "",
  ...r
})

/** Cloudflare Access or a set of direct registrations. */
export interface Provider {
  /** cloudflare-access | direct */
  kind: string
  teamDomain: string
  audience: string
  registrations: Array<Registration>
}

/** ui-access.json. */
export interface BrowserAccess {
  provider: Provider
  origin: string
  permissions: Array<string>
}

/**
 * What a provider added without saying gives everyone who signs in through it when no policy is
 * configured: nothing. Anyone may hold an account with a public provider, so permissions for all of
 * them are a choice to make on purpose.
 */
export const DEFAULT_BROWSER_PERMISSIONS: ReadonlyArray<string> = []

const TEAM_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/
const REGISTRATION_ID = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/

const trimmed = (s: string): boolean => s !== "" && s.trim() === s

/** The TS schema rules: the reason a configuration is invalid, or undefined. */
export const validateAccess = (b: BrowserAccess): string | undefined => {
  if (!validOrigin(b.origin))
    return "origin: Expected an exact HTTPS origin without path, credentials, or trailing slash."
  for (const p of b.permissions) if (!isPermission(p)) return `permissions: unknown permission ${p}`
  switch (b.provider.kind) {
    case "cloudflare-access":
      if (
        !TEAM_DOMAIN.test(b.provider.teamDomain) ||
        !trimmed(b.provider.audience) ||
        b.provider.registrations.length > 0
      ) {
        return "provider: invalid Cloudflare Access settings"
      }
      return undefined
    case "direct": {
      const regs = b.provider.registrations
      if (regs.length < 1 || regs.length > 16) return "provider.registrations: must list 1 to 16 registrations"
      const ids = new Set<string>()
      let magic = 0
      for (const r of regs) {
        if (!REGISTRATION_ID.test(r.id) || ids.has(r.id)) return "Identity provider registration IDs must be unique."
        ids.add(r.id)
        if (!trimmed(r.name) || byteLen(r.name) > 64) return "registration name is invalid"
        switch (r.kind) {
          case "oidc": {
            const ca = r.clientAuthentication
            if (
              !validIssuer(r.issuer) ||
              !trimmed(r.clientId) ||
              ca === undefined ||
              (ca.kind !== "none" && ca.kind !== "client-secret-basic") ||
              (ca.kind === "client-secret-basic" && ca.clientSecret === "")
            ) {
              return "Expected an HTTPS OIDC issuer without credentials, query, or fragment."
            }
            break
          }
          case "magic-link":
            magic++
            break
          case "github-oauth":
            break
          default:
            return `unknown registration kind ${r.kind}`
        }
      }
      if (magic > 1) return "Only one magic-link registration may be configured."
      return undefined
    }
  }
  return "provider: unknown kind"
}

// --- JSON -----------------------------------------------------------------------------------

/** A registration as json.Marshal writes it: the original for a GitHub one. */
export const registrationValue = (r: Registration): unknown => {
  if (r.raw !== undefined) return r.raw
  const out: Record<string, unknown> = { kind: r.kind, id: r.id, name: r.name }
  if (r.issuer !== "") out["issuer"] = r.issuer
  if (r.clientId !== "") out["clientId"] = r.clientId
  if (r.clientAuthentication !== undefined) {
    const ca: Record<string, unknown> = { kind: r.clientAuthentication.kind }
    if (r.clientAuthentication.clientSecret !== "") ca["clientSecret"] = r.clientAuthentication.clientSecret
    out["clientAuthentication"] = ca
  }
  if (r.clientSecret !== "") out["clientSecret"] = r.clientSecret
  return out
}

/** A configuration as json.Marshal writes the struct, in its field order. */
export const accessValue = (a: BrowserAccess): unknown => {
  const provider: Record<string, unknown> = { kind: a.provider.kind }
  if (a.provider.teamDomain !== "") provider["teamDomain"] = a.provider.teamDomain
  if (a.provider.audience !== "") provider["audience"] = a.provider.audience
  if (a.provider.registrations.length > 0) provider["registrations"] = a.provider.registrations.map(registrationValue)
  return { provider, origin: a.origin, permissions: a.permissions }
}

/** Reads one registration as Go's Registration.UnmarshalJSON does; throws DecodeError where Go fails. */
export const decodeRegistration = (v: unknown): Registration => {
  const f = decodeFields(v, {
    kind: "string",
    id: "string",
    name: "string",
    issuer: "string",
    clientId: "string",
    clientAuthentication: "any",
    clientSecret: "string"
  })
  let clientAuthentication: ClientAuth | undefined
  if (f["clientAuthentication"] !== undefined) {
    const ca = decodeFields(f["clientAuthentication"], { kind: "string", clientSecret: "string" })
    clientAuthentication = { kind: str(ca, "kind"), clientSecret: str(ca, "clientSecret") }
  }
  const r: Registration = {
    kind: str(f, "kind"),
    id: str(f, "id"),
    name: str(f, "name"),
    issuer: str(f, "issuer"),
    clientId: str(f, "clientId"),
    clientAuthentication,
    clientSecret: str(f, "clientSecret")
  }
  if (r.kind === "github-oauth") r.raw = v
  return r
}

/** Reads a configuration as Go decodes ui-access.json; throws DecodeError where Go fails. */
export const decodeAccess = (v: unknown): BrowserAccess => {
  const f = decodeFields(v, { provider: "any", origin: "string", permissions: "strings" })
  const p = decodeFields(f["provider"] ?? null, {
    kind: "string",
    teamDomain: "string",
    audience: "string",
    registrations: "any"
  })
  const regs = p["registrations"]
  if (regs !== undefined && !Array.isArray(regs)) throw new DecodeError("registrations: not a list")
  return {
    provider: {
      kind: str(p, "kind"),
      teamDomain: str(p, "teamDomain"),
      audience: str(p, "audience"),
      registrations: (regs ?? []).map((r: unknown) => decodeRegistration(r))
    },
    origin: str(f, "origin"),
    permissions: (f["permissions"] as Array<string> | undefined) ?? []
  }
}

/** Parses ui-access.json's text; undefined where Go's decoder fails. */
export const parseAccess = (text: string): BrowserAccess | undefined => {
  try {
    const v: unknown = decodeFirst(text)
    if (!isObject(v) && v !== null) return undefined
    return decodeAccess(v)
  } catch {
    return undefined
  }
}

/** A deep copy. */
export const cloneAccess = (a: BrowserAccess): BrowserAccess => ({
  provider: {
    ...a.provider,
    registrations: a.provider.registrations.map((r) => ({
      ...r,
      clientAuthentication: r.clientAuthentication === undefined ? undefined : { ...r.clientAuthentication }
    }))
  },
  origin: a.origin,
  permissions: [...a.permissions]
})

/** MarshalIndent(v, "", "  ") with Go's HTML-safe escapes. */
export const marshalIndent = (v: unknown): string =>
  (JSON.stringify(v, null, 2) ?? "null").replace(
    /[<>&\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`
  )

/** json.Marshal of the configuration. */
export const accessJSON = (a: BrowserAccess): string => marshal(accessValue(a))

// --- the file -------------------------------------------------------------------------------

/** ui-access.json, or email-delivery.json, could not be used: the message says what to do. */
export class AccessLoadError extends Data.TaggedError("AccessLoadError")<{ readonly message: string }> {}

/** A configuration Validate refused. */
export class InvalidAccessError extends Data.TaggedError("InvalidAccessError")<{ readonly message: string }> {}

export const accessPath = (rootDir: string): string => join(rootDir, "ui-access.json")

/** The file's bytes; undefined when it doesn't exist; AccessLoadError(unreadable) otherwise. */
export const readConfigFile = (path: string, unreadable: string) =>
  Effect.try({
    try: () => {
      try {
        return fs.readFileSync(path, "utf8")
      } catch (e) {
        if (e instanceof Error && "code" in e && e.code === "ENOENT") return undefined
        throw e
      }
    },
    catch: () => new AccessLoadError({ message: unreadable })
  })

/** Reads ui-access.json; undefined when browser access is off. */
export const loadAccess = Effect.fn("auth.loadAccess")(function* (rootDir: string) {
  const text = yield* readConfigFile(accessPath(rootDir), "Unable to read browser access configuration.")
  if (text === undefined) return undefined
  const a = parseAccess(text)
  if (a === undefined || validateAccess(a) !== undefined) {
    return yield* new AccessLoadError({
      message: "Invalid ui-access.json. Configure browser access again with the LocalBase CLI."
    })
  }
  a.permissions = canonical(a.permissions)
  return a
})

/** Atomically writes a 0600 file of v, indented, with a newline. */
export const writePrivate = (path: string, v: unknown) => writePrivateChecked(path, marshalIndent(v) + "\n")

/** Validates and writes ui-access.json. */
export const saveAccess = Effect.fn("auth.saveAccess")(function* (rootDir: string, a: BrowserAccess) {
  a.permissions = canonical(a.permissions)
  const invalid = validateAccess(a)
  if (invalid !== undefined) return yield* new InvalidAccessError({ message: invalid })
  yield* writePrivate(accessPath(rootDir), accessValue(a))
})

/** Removes a configuration file; false if it was absent. */
export const removeFile = (path: string) =>
  Effect.try({
    try: () => {
      try {
        fs.rmSync(path)
        return true
      } catch (e) {
        if (e instanceof Error && "code" in e && e.code === "ENOENT") return false
        throw e
      }
    },
    catch: (cause) => new AccessLoadError({ message: cause instanceof Error ? cause.message : String(cause) })
  })

/** Removes ui-access.json; false if it was absent. */
export const disableAccess = (rootDir: string) => removeFile(accessPath(rootDir))

/** Replaces or adds a direct registration (a Cloudflare provider is replaced by a direct one). */
export const upsertRegistration = (
  current: BrowserAccess | undefined,
  reg: Registration,
  origin: string,
  permissions: ReadonlyArray<string>
): BrowserAccess => {
  const regs =
    current !== undefined && current.provider.kind === "direct"
      ? current.provider.registrations.filter((r) => r.id !== reg.id)
      : []
  regs.push(reg)
  regs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return {
    provider: { kind: "direct", teamDomain: "", audience: "", registrations: regs },
    origin,
    permissions: canonical(permissions)
  }
}

/** not-found, disabled (none left) or configured. */
export const removeRegistration = (
  current: BrowserAccess | undefined,
  id: string
): { readonly state: "not-found" | "disabled" } | { readonly state: "configured"; readonly next: BrowserAccess } => {
  if (current === undefined || current.provider.kind !== "direct") return { state: "not-found" }
  const regs = current.provider.registrations.filter((r) => r.id !== id)
  if (regs.length === current.provider.registrations.length) return { state: "not-found" }
  if (regs.length === 0) return { state: "disabled" }
  return { state: "configured", next: { ...current, provider: { ...current.provider, registrations: regs } } }
}

/** The configuration without secrets, its keys in the order Go writes a map's. */
export const accessSummary = (b: BrowserAccess): Record<string, unknown> => {
  let provider: Record<string, unknown>
  if (b.provider.kind === "cloudflare-access") {
    provider = { audience: b.provider.audience, kind: b.provider.kind, teamDomain: b.provider.teamDomain }
  } else {
    provider = {
      kind: b.provider.kind,
      registrations: b.provider.registrations.map((r) => {
        switch (r.kind) {
          case "oidc":
            return {
              clientAuthentication: r.clientAuthentication?.kind ?? "",
              clientId: r.clientId,
              id: r.id,
              issuer: r.issuer,
              kind: r.kind,
              name: r.name
            }
          case "github-oauth":
            return { clientAuthentication: "client-secret", clientId: r.clientId, id: r.id, kind: r.kind, name: r.name }
        }
        return { id: r.id, kind: r.kind, name: r.name }
      })
    }
  }
  return { origin: b.origin, permissions: b.permissions, provider }
}
