// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/auth/jwt_test.go and keys_test.go. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as crypto from "node:crypto"
import { JWKS, type VerifyOptions } from "../../src/auth/jwt.ts"
import { publicKey, validScopes } from "../../src/auth/keys.ts"

const enc = (b: Uint8Array | string): string => Buffer.from(b).toString("base64url")

const HASH: Record<string, string> = { "256": "sha256", "384": "sha384", "512": "sha512" }

/** A compact JWS signed with alg. */
export const sign = (alg: string, kid: string, key: crypto.KeyObject, claims: Record<string, unknown>): string => {
  const signed = enc(JSON.stringify({ alg, kid, typ: "JWT" })) + "." + enc(JSON.stringify(claims))
  const data = Buffer.from(signed)
  let sig: Buffer
  if (alg === "EdDSA") sig = crypto.sign(null, data, key)
  else {
    const hash = HASH[alg.slice(2)] ?? "sha256"
    if (alg.startsWith("RS")) sig = crypto.sign(hash, data, key)
    else if (alg.startsWith("PS"))
      sig = crypto.sign(hash, data, {
        key,
        padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
        saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST
      })
    else sig = crypto.sign(hash, data, { key, dsaEncoding: "ieee-p1363" })
  }
  return signed + "." + enc(sig)
}

/** A fetch answering every request with body as JSON. */
export const serve = (body: () => unknown) => async (): Promise<Response> =>
  new Response(JSON.stringify(body()), { headers: { "Content-Type": "application/json" } })

const verify = (set: JWKS, tok: string, o: VerifyOptions) => Effect.runPromise(Effect.result(set.verify(tok, o)))

describe("jwt", () => {
  test("algorithms", async () => {
    const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
    const p256 = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" })
    const p384 = crypto.generateKeyPairSync("ec", { namedCurve: "P-384" })
    const p521 = crypto.generateKeyPairSync("ec", { namedCurve: "P-521" })
    const ed = crypto.generateKeyPairSync("ed25519")
    const jwk = (kid: string, k: crypto.KeyObject) => {
      const { d: _d, ...pub } = k.export({ format: "jwk" })
      return { ...pub, kid }
    }
    const keys = [
      jwk("r", rsa.publicKey),
      jwk("e256", p256.publicKey),
      jwk("e384", p384.publicKey),
      jwk("e521", p521.publicKey),
      jwk("ed", ed.publicKey)
    ]
    const set = new JWKS(
      "https://idp.example/jwks",
      serve(() => ({ keys }))
    )
    const exp = Math.floor(Date.now() / 1000) + 3600
    const claims = { iss: "https://issuer.example", aud: "client", sub: "u1", exp }
    const opts: VerifyOptions = {
      algorithms: ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"],
      issuer: "https://issuer.example",
      audience: "client",
      required: ["exp", "sub"]
    }
    const cases: Array<[string, string, crypto.KeyObject]> = [
      ["RS256", "r", rsa.privateKey],
      ["RS384", "r", rsa.privateKey],
      ["RS512", "r", rsa.privateKey],
      ["PS256", "r", rsa.privateKey],
      ["PS384", "r", rsa.privateKey],
      ["PS512", "r", rsa.privateKey],
      ["ES256", "e256", p256.privateKey],
      ["ES384", "e384", p384.privateKey],
      ["ES512", "e521", p521.privateKey],
      ["EdDSA", "ed", ed.privateKey]
    ]
    for (const [alg, kid, key] of cases) {
      const tok = sign(alg, kid, key, claims)
      expect([alg, (await verify(set, tok, opts))._tag]).toEqual([alg, "Success"])
      const parts = tok.split(".")
      const bad = enc(JSON.stringify({ ...claims, sub: "admin" }))
      expect([alg, (await verify(set, `${parts[0]}.${bad}.${parts[2]}`, opts))._tag]).toEqual([alg, "Failure"])
    }
    const mutations: Record<string, (m: Record<string, unknown>) => void> = {
      expired: (m) => (m["exp"] = Math.floor(Date.now() / 1000) - 60),
      issuer: (m) => (m["iss"] = "https://evil.example"),
      audience: (m) => (m["aud"] = ["other"]),
      "no sub": (m) => delete m["sub"]
    }
    for (const [name, mutate] of Object.entries(mutations)) {
      const m: Record<string, unknown> = { ...claims }
      mutate(m)
      expect([name, (await verify(set, sign("RS256", "r", rsa.privateKey, m), opts))._tag]).toEqual([name, "Failure"])
    }
    const disallowed = await verify(set, sign("RS256", "r", rsa.privateKey, claims), { algorithms: ["ES256"] })
    expect(disallowed._tag).toBe("Failure")
    const none = enc(JSON.stringify({ alg: "none" })) + "." + enc(JSON.stringify(claims)) + "."
    expect((await verify(set, none, opts))._tag).toBe("Failure")
  })

  test("a short RSA key is refused", async () => {
    const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 1024 })
    const keys = [{ ...rsa.publicKey.export({ format: "jwk" }), kid: "r" }]
    const set = new JWKS(
      "https://idp.example/jwks",
      serve(() => ({ keys }))
    )
    const tok = sign("RS256", "r", rsa.privateKey, { sub: "u" })
    expect((await verify(set, tok, { algorithms: ["RS256"] }))._tag).toBe("Failure")
  })
})

describe("keys", () => {
  test("public key", () => {
    const when = "2026-01-02T00:00:00.000Z"
    const k = {
      id: "key_1",
      name: "n",
      prefix: "lb_abc",
      keyHash: "secret-hash",
      scopes: [] as Array<string>,
      createdAt: "c",
      lastRotatedAt: "r",
      expiresAt: undefined,
      revokedAt: undefined
    }
    expect(JSON.stringify(publicKey(k))).toBe(
      `{"createdAt":"c","id":"key_1","lastRotatedAt":"r","name":"n","prefix":"lb_abc","scopes":[]}`
    )
    expect(JSON.stringify(publicKey({ ...k, scopes: ["models:read"], expiresAt: when, revokedAt: when }))).toBe(
      `{"createdAt":"c","expiresAt":"2026-01-02T00:00:00.000Z","id":"key_1","lastRotatedAt":"r","name":"n","prefix":"lb_abc","revokedAt":"2026-01-02T00:00:00.000Z","scopes":["models:read"]}`
    )
  })

  test("valid scopes", () => {
    expect(validScopes(["keys:read", "inference:chat", "keys:read"])).toEqual(["inference:chat", "keys:read"])
    expect(validScopes([])).toEqual([])
    expect(validScopes(["keys:read", "keys:everything"])).toBeUndefined()
    expect(validScopes([""])).toBeUndefined()
  })
})

/**
 * internal/auth/jwt_fuzz_test.go's seeds, and random tokens built from them: nothing here can be signed
 * by the key held, so nothing may be accepted.
 */
describe("JWKS verify, fuzz seeds", () => {
  test("accepts nothing it cannot have signed", async () => {
    const pub = crypto.generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" })
    const set = new JWKS("https://keys.invalid/", async () => {
      throw new Error("no network here")
    })
    set.setKeys([{ kty: "OKP", kid: "k", crv: "Ed25519", x: String(pub.x), use: "", alg: "", n: "", e: "", y: "" }])
    const opts: VerifyOptions = {
      algorithms: ["RS256", "PS256", "ES256", "ES384", "ES512", "EdDSA"],
      issuer: "i",
      audience: "a",
      required: ["exp", "sub"]
    }
    const part = (s: string) => enc(s)
    const seeds = [
      "",
      ".",
      "..",
      "a.b.c",
      part(`{"alg":"EdDSA","kid":"k"}`) +
        "." +
        part(`{"iss":"i","aud":"a","sub":"s","exp":9999999999}`) +
        "." +
        part("x"),
      part(`{"alg":"none"}`) + "." + part(`{}`) + ".",
      part(`{"alg":"HS256","kid":"k"}`) + "." + part(`{}`) + "." + part("x"),
      part(`{"alg":"ES256","kid":"k"}`) + "." + part(`[]`) + "." + part("x".repeat(64)),
      part(`{"alg":1,"kid":[]}`) + "." + part(`null`) + "." + part("x"),
      part(`{"alg":"EdDSA","kid":"unknown"}`) + "." + part(`{"exp":"soon","aud":[1,null]}`) + "." + part("x")
    ]
    const random = Array.from({ length: 500 }, (_, i) => {
      const seed = seeds[i % seeds.length]!
      const bytes = Buffer.from(seed)
      if (bytes.length > 0) bytes[crypto.randomInt(bytes.length)] = crypto.randomInt(256)
      return bytes.toString("latin1")
    })
    for (const token of [...seeds, ...random])
      expect([token, (await verify(set, token, opts))._tag]).toEqual([token, "Failure"])
  })
})
