// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * JWS verification with a JWKS (internal/auth/jwt.go, which replaces jose): RS256/384/512,
 * PS256/384/512, ES256/384/512 and EdDSA (Ed25519), with issuer, audience, expiry and required-claim
 * checks. Signatures are checked with node:crypto.
 */
import { Data, Effect, Semaphore } from "effect"
import { constants, createPublicKey, type KeyObject, verify } from "node:crypto"
import { decodeFirst } from "./godecode.ts"

/** How long after a failed fetch the next one waits: every caller waits behind a fetch. */
export const JWKS_RETRY_WAIT_MS = 30_000
/** The longest a fetch can hold up the callers behind it. */
export const JWKS_FETCH_LIMIT_MS = 5_000

/** A token that doesn't verify, or a key set that can't be fetched. */
export class JwtError extends Data.TaggedError("JwtError")<{ readonly message: string }> {}

export interface Jwk {
  readonly kty: string
  readonly kid: string
  readonly alg: string
  readonly use: string
  readonly crv: string
  readonly n: string
  readonly e: string
  readonly x: string
  readonly y: string
}

interface ParsedKey {
  readonly jwk: Jwk
  readonly key: KeyObject
  /** RSA modulus bits, or the EC field size in bytes. */
  readonly size: number
}

const B64URL = /^[A-Za-z0-9_-]*$/

/** base64.RawURLEncoding.DecodeString after trimming "=": undefined where Go errors. */
export const b64 = (s: string): Uint8Array | undefined => {
  const t = s.replace(/=+$/, "").replace(/[\r\n]/g, "")
  if (!B64URL.test(t) || t.length % 4 === 1) return undefined
  return new Uint8Array(Buffer.from(t, "base64url"))
}

const strip = (b: Uint8Array): Uint8Array => {
  let i = 0
  while (i < b.length && b[i] === 0) i++
  return b.subarray(i)
}

const bitLen = (b: Uint8Array): number => {
  const s = strip(b)
  return s.length === 0 ? 0 : (s.length - 1) * 8 + (32 - Math.clz32(s[0] ?? 0))
}

const CURVES: Readonly<Record<string, number>> = { "P-256": 32, "P-384": 48, "P-521": 66 }

const padTo = (b: Uint8Array, size: number): Uint8Array | undefined => {
  const s = strip(b)
  if (s.length > size) return undefined
  const out = new Uint8Array(size)
  out.set(s, size - s.length)
  return out
}

const enc = (b: Uint8Array) => Buffer.from(b).toString("base64url")

/** A JWK's public key, or undefined for one Go's parse refuses. */
export const parseJwk = (k: Jwk): ParsedKey | undefined => {
  try {
    switch (k.kty) {
      case "RSA": {
        const n = b64(k.n)
        const e = b64(k.e)
        if (n === undefined || e === undefined || e.length > 8) return undefined
        const sn = strip(n)
        const se = strip(e)
        if (sn.length === 0 || se.length === 0) return undefined
        const key = createPublicKey({ key: { kty: "RSA", n: enc(sn), e: enc(se) }, format: "jwk" })
        return { jwk: k, key, size: bitLen(sn) }
      }
      case "EC": {
        const size = CURVES[k.crv]
        if (size === undefined) return undefined
        const xb = b64(k.x)
        const yb = b64(k.y)
        if (xb === undefined || yb === undefined) return undefined
        const x = padTo(xb, size)
        const y = padTo(yb, size)
        if (x === undefined || y === undefined) return undefined
        // createPublicKey refuses a point that isn't on the curve.
        const key = createPublicKey({ key: { kty: "EC", crv: k.crv, x: enc(x), y: enc(y) }, format: "jwk" })
        return { jwk: k, key, size }
      }
      case "OKP": {
        const x = b64(k.x)
        if (x === undefined || k.crv !== "Ed25519" || x.length !== 32) return undefined
        const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: enc(x) }, format: "jwk" })
        return { jwk: k, key, size: 32 }
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

const hashFor = (alg: string): string => {
  switch (alg.slice(2)) {
    case "256":
      return "sha256"
    case "384":
      return "sha384"
  }
  return "sha512"
}

const ES_SIZES: Readonly<Record<string, number>> = { ES256: 32, ES384: 48, ES512: 66 }

const verifySig = (alg: string, k: ParsedKey, signed: Uint8Array, sig: Uint8Array): boolean => {
  try {
    const type = k.key.asymmetricKeyType
    if (alg === "EdDSA") return type === "ed25519" && verify(null, signed, k.key, sig)
    switch (alg.slice(0, 2)) {
      case "RS":
        return type === "rsa" && k.size >= 2048 && verify(hashFor(alg), signed, k.key, sig)
      case "PS":
        return (
          type === "rsa" &&
          k.size >= 2048 &&
          verify(
            hashFor(alg),
            signed,
            { key: k.key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST },
            sig
          )
        )
      case "ES": {
        if (type !== "ec" || k.size !== ES_SIZES[alg] || sig.length !== 2 * k.size) return false
        return verify(hashFor(alg), signed, { key: k.key, dsaEncoding: "ieee-p1363" }, sig)
      }
    }
  } catch {
    return false
  }
  return false
}

const field = (m: Record<string, unknown>, name: string): string => {
  const v = m[name]
  return typeof v === "string" ? v : ""
}

/** A JWK as Go's jwk.UnmarshalJSON reads it: the standard member names, strings only. */
export const readJwk = (v: unknown): Jwk | undefined => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined
  const m = v as Record<string, unknown>
  return {
    kty: field(m, "kty"),
    kid: field(m, "kid"),
    alg: field(m, "alg"),
    use: field(m, "use"),
    crv: field(m, "crv"),
    n: field(m, "n"),
    e: field(m, "e"),
    x: field(m, "x"),
    y: field(m, "y")
  }
}

/** The claim checks. now is milliseconds since the epoch; undefined is the clock. */
export interface VerifyOptions {
  readonly algorithms: ReadonlyArray<string>
  readonly issuer?: string | undefined
  readonly audience?: string | undefined
  readonly required?: ReadonlyArray<string> | undefined
  readonly now?: number | undefined
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>

const MAX_JWKS = 1 << 20

/** Reads at most limit bytes of a body, then stops. */
export const readLimited = async (resp: Response, limit: number): Promise<Uint8Array> => {
  if (resp.body === null) return new Uint8Array()
  const reader = resp.body.getReader()
  const chunks: Array<Uint8Array> = []
  let size = 0
  try {
    while (size <= limit) {
      const { value, done } = await reader.read()
      if (done) break
      chunks.push(value)
      size += value.length
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return new Uint8Array(Buffer.concat(chunks).subarray(0, limit + 1))
}

/**
 * A cached remote key set (cooldown 30 s between refetches, cache 10 min), like jose's
 * createRemoteJWKSet. One fetch at a time: callers wait behind it, and after a failure nobody fetches
 * again for JWKS_RETRY_WAIT_MS.
 */
export class JWKS {
  keys: Map<string, Array<ParsedKey>> | undefined = undefined
  /** When the keys were fetched (ms). */
  fetched = 0
  /** When a fetch last failed (ms). */
  failed = 0
  err: JwtError | undefined = undefined
  /** Tests shorten JWKS_FETCH_LIMIT_MS. */
  fetchLimitMs = JWKS_FETCH_LIMIT_MS
  private readonly lock = Semaphore.makeUnsafe(1)

  constructor(
    readonly url: string,
    readonly fetch: Fetch = (input, init) => globalThis.fetch(input, init)
  ) {}

  /** Holds keys as if just fetched (tests, and a caller that has a set). */
  setKeys(keys: ReadonlyArray<Jwk>, at = Date.now()): void {
    this.keys = this.index(keys)
    this.fetched = at
  }

  private index(keys: ReadonlyArray<Jwk>): Map<string, Array<ParsedKey>> {
    const out = new Map<string, Array<ParsedKey>>()
    for (const k of keys) {
      if (k.use !== "" && k.use !== "sig") continue
      const parsed = parseJwk(k)
      if (parsed === undefined) continue
      const list = out.get(k.kid)
      if (list === undefined) out.set(k.kid, [parsed])
      else list.push(parsed)
    }
    return out
  }

  private async fetchKeys(): Promise<void> {
    const resp = await this.fetch(this.url, {
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(this.fetchLimitMs)
    })
    if (resp.status !== 200) {
      await resp.body?.cancel().catch(() => {})
      throw new Error(`JWKS fetch failed: ${resp.status}`)
    }
    // json.Decoder.Decode: the first value, trailing bytes ignored; null leaves the set empty.
    const set: unknown = decodeFirst(new TextDecoder().decode(await readLimited(resp, MAX_JWKS - 1)))
    if (typeof set !== "object" || Array.isArray(set)) throw new Error("JWKS: not an object")
    const entry = set === null ? undefined : Object.entries(set).find(([k]) => k.toLowerCase() === "keys")?.[1]
    if (entry !== undefined && entry !== null && !Array.isArray(entry)) throw new Error("JWKS: keys is not a list")
    const keys: Array<Jwk> = []
    for (const v of (entry ?? []) as Array<unknown>) {
      if (v !== null && (typeof v !== "object" || Array.isArray(v))) throw new Error("JWKS: a key is not an object")
      const k = readJwk(v)
      if (k !== undefined) keys.push(k)
    }
    this.keys = this.index(keys)
    this.fetched = Date.now()
  }

  /** The keys a token naming kid could be signed with ("" for all of them). */
  candidates(kid: string): Effect.Effect<Array<ParsedKey>, JwtError> {
    const self = this
    return this.lock.withPermit(
      Effect.gen(function* () {
        const t = Date.now()
        const stale = self.keys === undefined || t - self.fetched > 10 * 60_000
        const known = self.keys?.has(kid) ?? false
        if ((stale || (!known && t - self.fetched > 30_000)) && t - self.failed >= JWKS_RETRY_WAIT_MS) {
          // Not interruptible by the caller: others are waiting on this, and one who hangs up
          // shouldn't make it a failure they then have to wait out.
          const r = yield* Effect.uninterruptible(Effect.result(Effect.tryPromise(() => self.fetchKeys())))
          if (r._tag === "Failure") {
            self.failed = Date.now()
            const cause = r.failure.cause
            self.err = new JwtError({ message: cause instanceof Error ? cause.message : String(cause) })
          }
        }
        if (self.keys === undefined) return yield* self.err ?? new JwtError({ message: "no keys" })
        if (kid !== "") return [...(self.keys.get(kid) ?? [])]
        return [...self.keys.values()].flat()
      })
    )
  }

  /** Checks a compact JWS and returns its claims. */
  verify(token: string, o: VerifyOptions): Effect.Effect<Record<string, unknown>, JwtError> {
    const self = this
    const fail = (message: string) => Effect.fail(new JwtError({ message }))
    return Effect.gen(function* () {
      const parts = token.split(".")
      if (parts.length !== 3) return yield* fail("malformed token")
      const [h = "", p = "", s = ""] = parts
      const hb = b64(h)
      if (hb === undefined) return yield* fail("malformed header")
      const header = decodeHeader(hb)
      if (header === undefined || header.crit) return yield* fail("malformed header")
      if (!o.algorithms.includes(header.alg)) return yield* fail("algorithm not allowed")
      const sig = b64(s)
      if (sig === undefined) return yield* fail("malformed signature")
      const keys = yield* self.candidates(header.kid)
      const signed = new TextEncoder().encode(h + "." + p)
      const verified = keys.some(
        (k) => (k.jwk.alg === "" || k.jwk.alg === header.alg) && verifySig(header.alg, k, signed, sig)
      )
      if (!verified) return yield* fail("signature verification failed")
      const pb = b64(p)
      if (pb === undefined) return yield* fail("malformed payload")
      let claims: unknown
      try {
        claims = JSON.parse(new TextDecoder("utf-8", { fatal: false }).decode(pb))
      } catch {
        return yield* fail("malformed payload")
      }
      if (typeof claims !== "object" || claims === null || Array.isArray(claims))
        return yield* fail("malformed payload")
      const c = claims as Record<string, unknown>
      const t = Math.floor((o.now ?? Date.now()) / 1000)
      for (const name of o.required ?? []) if (!Object.hasOwn(c, name)) return yield* fail(`missing claim ${name}`)
      const exp = c["exp"]
      if (typeof exp === "number") {
        if (t >= exp) return yield* fail("token expired")
      } else if (Object.hasOwn(c, "exp")) {
        return yield* fail("bad exp")
      }
      const nbf = c["nbf"]
      if (typeof nbf === "number" && t < nbf) return yield* fail("token not yet valid")
      if (o.issuer !== undefined && o.issuer !== "" && c["iss"] !== o.issuer) return yield* fail("issuer mismatch")
      if (o.audience !== undefined && o.audience !== "") {
        const aud = c["aud"]
        const match = typeof aud === "string" ? aud === o.audience : Array.isArray(aud) && aud.includes(o.audience)
        if (!match) return yield* fail("audience mismatch")
      }
      return c
    })
  }
}

/** The header as Go decodes it into {Alg, Kid, Typ string; Crit []string}; undefined where Go errors. */
const decodeHeader = (
  b: Uint8Array
): { readonly alg: string; readonly kid: string; readonly crit: boolean } | undefined => {
  let v: unknown
  try {
    v = JSON.parse(new TextDecoder().decode(b))
  } catch {
    return undefined
  }
  if (v === null) return { alg: "", kid: "", crit: false }
  if (typeof v !== "object" || Array.isArray(v)) return undefined
  let alg = ""
  let kid = ""
  let crit = false
  for (const [key, value] of Object.entries(v)) {
    const k = key.toLowerCase()
    if (k === "alg" || k === "kid" || k === "typ") {
      if (value !== null && typeof value !== "string") return undefined
      if (k === "alg") alg = value ?? ""
      if (k === "kid") kid = value ?? ""
    } else if (k === "crit") {
      if (value !== null && (!Array.isArray(value) || !value.every((x) => x === null || typeof x === "string"))) {
        return undefined
      }
      crit = Array.isArray(value) && value.length > 0
    }
  }
  return { alg, kid, crit }
}
