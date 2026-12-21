// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Auth profiles (internal/acquire/profiles.go): LocalBase's private credential storage for download
 * headers, `<root>/credentials/auth-profiles.json`, mode 0600 in a 0700 directory. Model records
 * reference a profile by id; header values never leave this file except as request headers to the
 * profile's origins. Also the redaction every message about a download goes through.
 */
import { Config, Data, Effect } from "effect"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import * as J from "../models/gojson.ts"
import { parse as goParse, toStringWithoutUser } from "../obs/goUrl.ts"
import { isNotExist, readOwnedRegular, UnsafeFileError, writePrivateChecked } from "../safefile/safefile.ts"
import { goQuote } from "../termsafe/termsafe.ts"

/** A message about a profile, a source or a download: Go's plain errors. */
export class AcquireError extends Data.TaggedError("AcquireError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

const fail = (message: string) => new AcquireError({ message })

/** A named set of request headers scoped to origins. */
export interface Profile {
  readonly id: string
  /** exact scheme://host[:port] */
  readonly origins: ReadonlyArray<string>
  /** name -> secret value */
  readonly headers: Readonly<Record<string, string>>
}

/** A profile without its secret values. */
export interface PublicProfile {
  readonly id: string
  readonly origins: ReadonlyArray<string>
  readonly headerNames: ReadonlyArray<string>
}

/** Go's sort.Strings order. */
export const byteOrder = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b))

/** Strips the values. */
export const publicProfile = (p: Profile): PublicProfile => ({
  id: p.id,
  origins: p.origins,
  headerNames: Object.keys(p.headers).sort(byteOrder)
})

/** Reserved headers belong to the downloader: they frame the transfer and cannot be set by a profile. */
const RESERVED = new Set([
  "Range",
  "If-Range",
  "Host",
  "Content-Length",
  "Transfer-Encoding",
  "Connection",
  "Accept-Encoding",
  "Te",
  "Trailer",
  "Upgrade",
  "Proxy-Authorization",
  "Proxy-Connection",
  "Keep-Alive"
])

const TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

/** http.CanonicalHeaderKey: each word capitalized; a name that isn't a token is returned as it is. */
export const canonicalHeaderKey = (name: string): string => {
  if (!TOKEN_RE.test(name)) return name
  let upper = true
  let out = ""
  for (const c of name) {
    out += upper ? c.toUpperCase() : c.toLowerCase()
    upper = c === "-"
  }
  return out
}

/** Whether a header name, in any case, is the downloader's own. */
export const reserved = (name: string): boolean => RESERVED.has(canonicalHeaderKey(name))

const PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/
/**
 * A host of lower-case ASCII labels, none empty, so no letter from another alphabet, and no upper
 * case, can make a host look like one it isn't.
 */
const LOWER_ASCII_HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/

/**
 * Names the profile whose origins may also receive the Hugging Face token: Hugging Face's own hosts,
 * such as its CDN cas-bridge.xethub.hf.co. Without it the token goes to the Hugging Face endpoint
 * only, and CDN downloads are anonymous, as signed CDN URLs need no token.
 */
export const HF_PROFILE_ID = "huggingface"

/** HF_ENDPOINT, trimmed of trailing slashes, or Hugging Face itself. */
export const hfEndpointOf = (raw: string): string => {
  const v = raw.replace(/\/+$/, "")
  return v !== "" ? v : "https://huggingface.co"
}

/** The Hugging Face base URL (HF_ENDPOINT overrides it). */
export const hfEndpoint: Effect.Effect<string> = Config.String("HF_ENDPOINT").pipe(
  Effect.orElseSucceed(() => ""),
  Effect.map(hfEndpointOf)
)

/** The scheme://host[:port] of an http(s) URL, or undefined (Go: "not an http(s) URL"). */
export const origin = (raw: string): string | undefined => {
  const u = goParse(raw)
  if (u === undefined || (u.scheme !== "https" && u.scheme !== "http") || u.host === "") return undefined
  return u.scheme + "://" + u.host.toLowerCase()
}

/** The origin HF_ENDPOINT names, from the environment and never from a profile. */
export const hfEndpointOrigin: Effect.Effect<string> = Effect.map(hfEndpoint, (e) => origin(e) ?? "")

/**
 * Whether the huggingface profile may name an origin: the origin HF_ENDPOINT names, or one of
 * Hugging Face's own, written as https:// and the host alone: huggingface.co or hf.co, or a
 * subdomain of either at any depth. hf.space isn't one of them, as anyone can run a Space there.
 */
export const hfOwnOrigin = (raw: string, endpoint: string): boolean => {
  const o = raw.endsWith("/") ? raw.slice(0, -1) : raw
  if (endpoint !== "" && o === endpoint) return true
  const u = goParse(o)
  if (u === undefined || o !== "https://" + u.host || !LOWER_ASCII_HOST.test(u.host)) return false
  return ["huggingface.co", "hf.co"].some((own) => u.host === own || u.host.endsWith("." + own))
}

/** Keeps a value from a file short in a message. */
const shown = (s: string, max: number): string => {
  const r = [...s]
  return r.length > max ? r.slice(0, max).join("") + "..." : s
}

/**
 * Checks a profile against the origin HF_ENDPOINT named when the profiles were read: the profile with
 * its origins normalized, or Go's error text.
 */
export const check = (p: Profile, endpoint: string): { readonly profile: Profile } | { readonly why: string } => {
  const why = (s: string) => ({ why: s })
  if (!PROFILE_ID_RE.test(p.id))
    return why(`profile id ${goQuote(p.id)} must be lowercase letters, digits, '.', '_' or '-'`)
  if (p.origins.length === 0) return why("a profile needs at least one origin it may be sent to")
  const origins: Array<string> = []
  for (const o of p.origins) {
    if (p.id === HF_PROFILE_ID && !hfOwnOrigin(o, endpoint)) {
      return why(
        `origin ${goQuote(o)} isn't Hugging Face's own: the huggingface profile can only name huggingface.co, hf.co, their subdomains, or the origin HF_ENDPOINT names`
      )
    }
    const norm = origin(o)
    const lower = o.toLowerCase()
    if (norm === undefined || (lower.endsWith("/") ? lower.slice(0, -1) : lower) !== norm) {
      return why(`origin ${goQuote(o)} must be exactly scheme://host[:port]`)
    }
    origins.push(norm)
  }
  const names = Object.keys(p.headers)
  if (names.length === 0 && p.id !== HF_PROFILE_ID) return why("a profile needs at least one header")
  for (const name of names) {
    const value = p.headers[name] ?? ""
    const canon = canonicalHeaderKey(name)
    if (!HEADER_NAME_RE.test(name)) return why(`header name ${goQuote(name)} is not a valid HTTP header name`)
    if (RESERVED.has(canon)) return why(`header ${canon} is controlled by the downloader`)
    if (value === "" || /[\r\n\0]/.test(value) || Buffer.byteLength(value) > 16384) {
      return why(`header ${canon} needs a single-line value (at most 16 KiB)`)
    }
  }
  return { profile: { ...p, origins } }
}

/** Checks a profile, with HF_ENDPOINT as the environment says now: the profile, its origins normalized. */
export const validate = Effect.fn("acquire.validateProfile")(function* (p: Profile) {
  const c = check(p, yield* hfEndpointOrigin)
  if ("why" in c) return yield* fail(c.why)
  return c.profile
})

/** Whether the profile may be sent to origin. */
export const allows = (p: Profile, o: string): boolean => p.origins.includes(o)

/** Whether the profile gives a header a value, whatever case it writes the name in. */
export const sets = (p: Profile, name: string): boolean =>
  Object.entries(p.headers).some(([k, v]) => v !== "" && k.toLowerCase() === name.toLowerCase())

export const profilesPath = (rootDir: string): string => join(rootDir, "credentials", "auth-profiles.json")

// ---- the file

const profileCodec: J.Codec<Profile> = J.struct<Profile>("Profile", "acquire.Profile", {
  id: J.field(J.string),
  origins: J.field(J.slice(J.string)),
  headers: J.field(J.stringMap(J.string))
})

interface ProfileFile {
  profiles: ReadonlyArray<Profile>
}

const fileCodec: J.Codec<ProfileFile> = J.struct<ProfileFile>("Profiles", "acquire.Profiles", {
  profiles: J.field(J.slice(profileCodec))
})

/** A profile kept out of use, and why, in validate's words, which quote what they show. */
interface InvalidProfile {
  readonly id: string
  readonly why: string
}

/** The profile file. Loaded with {@link loadProfiles}, it holds only profiles that passed their checks. */
export class Profiles {
  /** Say what the huggingface profile named and can't, which was left out. */
  readonly warnings: Array<string> = []
  /** @internal */
  readonly invalid: Array<InvalidProfile> = []

  constructor(readonly profiles: Array<Profile> = []) {}

  /** A profile, or undefined. */
  get(id: string): Profile | undefined {
    return this.profiles.find((p) => p.id === id)
  }

  /** Why the profile with this id is kept out of use, or undefined if it isn't. */
  invalidError(id: string): AcquireError | undefined {
    const p = this.invalid.find((x) => x.id === id)
    return p === undefined ? undefined : fail(`download profile ${goQuote(shown(p.id, 64))} is not valid: ${p.why}`)
  }

  /** Every profile kept out of use, as {@link invalidError} says them. */
  problems(): Array<AcquireError> {
    return this.invalid.flatMap((p) => this.invalidError(p.id) ?? [])
  }

  /** The first profile kept out of use, or undefined. */
  firstInvalid(): AcquireError | undefined {
    const first = this.invalid[0]
    return first === undefined ? undefined : this.invalidError(first.id)
  }
}

/**
 * Reads the file as written, for the commands that change it, so a profile that fails its checks
 * can still be replaced or removed. A missing file is empty.
 */
export const readProfiles = Effect.fn("acquire.readProfiles")(function* (rootDir: string) {
  const read = yield* Effect.result(readOwnedRegular(profilesPath(rootDir)))
  if (read._tag === "Failure") {
    if (isNotExist(read.failure)) return new Profiles()
    if (read.failure instanceof UnsafeFileError) return yield* read.failure
    return yield* fail("unable to read the auth profiles")
  }
  const { value, err } = J.unmarshal(read.success, fileCodec)
  if (err !== undefined) return yield* fail("the auth profile file is not valid JSON")
  return new Profiles([...value.profiles])
})

/**
 * Reads the profiles for use. Each passes validate, against HF_ENDPOINT as it is now, read once for
 * all of them. An origin the huggingface profile can't name is left out, with a warning, and the
 * rest of that profile still works. Any other profile that fails is kept out of use, and naming it
 * is an error: see {@link Profiles.invalidError}. A missing file is empty.
 */
export const loadProfiles = Effect.fn("acquire.loadProfiles")(function* (rootDir: string) {
  const raw = yield* readProfiles(rootDir)
  const endpoint = yield* hfEndpointOrigin
  const out = new Profiles()
  for (let p of raw.profiles) {
    if (p.id === HF_PROFILE_ID) {
      const kept: Array<string> = []
      for (const o of p.origins) {
        if (hfOwnOrigin(o, endpoint)) {
          kept.push(o)
          continue
        }
        out.warnings.push(
          `The huggingface download profile names ${goQuote(shown(o, 200))}, which isn't Hugging Face's own, so the Hugging Face token isn't sent there.`
        )
      }
      if (kept.length === 0) continue // nothing left to add: the token goes to HF_ENDPOINT's origin alone
      p = { ...p, origins: kept }
    }
    const c = check(p, endpoint)
    if ("why" in c) {
      out.invalid.push({ id: p.id, why: shown(c.why, 300) })
      continue
    }
    out.profiles.push(c.profile)
  }
  return out
})

const saveProfiles = Effect.fn("acquire.saveProfiles")(function* (rootDir: string, ps: Profiles) {
  const dir = dirname(profilesPath(rootDir))
  yield* Effect.try({
    try: () => {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      fs.chmodSync(dir, 0o700)
    },
    catch: (e) => new AcquireError({ message: e instanceof Error ? e.message : String(e), cause: e })
  })
  yield* writePrivateChecked(profilesPath(rootDir), J.marshalIndent({ profiles: ps.profiles }, fileCodec))
})

/** Adds or replaces a profile. */
export const saveProfile = Effect.fn("acquire.saveProfile")(function* (rootDir: string, p: Profile) {
  const mine = yield* validate(p)
  const ps = yield* readProfiles(rootDir)
  const i = ps.profiles.findIndex((x) => x.id === mine.id)
  if (i >= 0) ps.profiles[i] = mine
  else ps.profiles.push(mine)
  yield* saveProfiles(rootDir, ps)
})

/** Deletes a profile; false when it did not exist. */
export const removeProfile = Effect.fn("acquire.removeProfile")(function* (rootDir: string, id: string) {
  const ps = yield* readProfiles(rootDir)
  const i = ps.profiles.findIndex((p) => p.id === id)
  if (i < 0) return false
  ps.profiles.splice(i, 1)
  yield* saveProfiles(rootDir, ps)
  return true
})

/**
 * The origins the huggingface profile adds for the token, after its checks. What it names and can't
 * is logged as a warning (event acquire.profile-origin-ignored).
 */
export const hfTokenOrigins = Effect.fn("acquire.hfTokenOrigins")(function* (rootDir: string) {
  if (rootDir === "") return []
  const loaded = yield* Effect.result(loadProfiles(rootDir))
  if (loaded._tag === "Failure") return []
  const ps = loaded.success
  for (const w of ps.warnings) {
    yield* Effect.logWarning(w).pipe(Effect.annotateLogs({ event: "acquire.profile-origin-ignored" }))
  }
  return ps.get(HF_PROFILE_ID)?.origins ?? []
})

// ---- redaction

/** url.QueryEscape. */
const queryEscape = (s: string): string => {
  let out = ""
  for (const b of new TextEncoder().encode(s)) {
    const c = String.fromCharCode(b)
    if (/[A-Za-z0-9\-_.~]/.test(c)) out += c
    else if (c === " ") out += "+"
    else out += "%" + b.toString(16).toUpperCase().padStart(2, "0")
  }
  return out
}

/** url.QueryUnescape, or undefined for a bad escape. */
const queryUnescape = (s: string): string | undefined => {
  if (/%(?![0-9A-Fa-f]{2})/.test(s)) return undefined
  const bytes: Array<number> = []
  const enc = new TextEncoder()
  for (let i = 0; i < s.length; i++) {
    const c = s[i] ?? ""
    if (c === "%") {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16))
      i += 2
    } else if (c === "+") bytes.push(0x20)
    else bytes.push(...enc.encode(c))
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}

/**
 * Removes credentials from a URL for display: user info, every query value (signed URLs carry their
 * signature there) and the fragment.
 */
export const redactUrl = (raw: string): string => {
  const u = goParse(raw)
  if (u === undefined) return "[unparseable URL]"
  if (u.rawQuery === "") return toStringWithoutUser(u, "")
  const keys = new Set<string>()
  for (const part of u.rawQuery.split("&")) {
    if (part === "" || part.includes(";")) continue
    const eq = part.indexOf("=")
    const k = queryUnescape(eq < 0 ? part : part.slice(0, eq))
    const v = eq < 0 ? "" : queryUnescape(part.slice(eq + 1))
    if (k === undefined || v === undefined) continue
    keys.add(k)
  }
  return toStringWithoutUser(
    u,
    [...keys]
      .sort(byteOrder)
      .map((k) => queryEscape(k) + "=REDACTED")
      .join("&")
  )
}

/** Removes known secret values from text. */
export class Redactor {
  private secrets: Array<string> = []

  /** Registers secret values (empty and very short values are ignored to avoid mangling text). */
  add(...values: ReadonlyArray<string>): void {
    for (const v of values) if (Buffer.byteLength(v) >= 4) this.secrets.push(v)
    this.secrets.sort((a, b) => b.length - a.length)
  }

  /** s with every secret replaced. */
  text(s: string): string {
    let out = s
    for (const v of this.secrets) out = out.replaceAll(v, "[REDACTED]")
    return out
  }
}

/** A redactor for a profile's header values. */
export const redactorFor = (p: Profile | undefined): Redactor => {
  const r = new Redactor()
  if (p !== undefined) for (const v of Object.values(p.headers)) r.add(v)
  return r
}
