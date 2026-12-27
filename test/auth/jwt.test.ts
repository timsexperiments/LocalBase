// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import * as crypto from "node:crypto"
import { JWKS, JWKS_RETRY_WAIT_MS, type VerifyOptions } from "../../src/auth/jwt.ts"
import { type Claims, segment, withClaims } from "./idp.ts"

const JWKS_URL = "https://idp.example/jwks"

const pss = (key: crypto.KeyObject) => ({
  key,
  padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
  saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST
})

const signWith = (alg: string, key: crypto.KeyObject, data: Buffer): Buffer => {
  if (alg === "EdDSA") return crypto.sign(null, data, key)
  const hash = "sha" + alg.slice(2)
  if (alg.startsWith("ES")) return crypto.sign(hash, data, { key, dsaEncoding: "ieee-p1363" })
  return crypto.sign(hash, data, alg.startsWith("PS") ? pss(key) : key)
}

const rsa = (modulusLength = 2048) => crypto.generateKeyPairSync("rsa", { modulusLength })
const ec = (namedCurve: string) => crypto.generateKeyPairSync("ec", { namedCurve })
const keys = {
  rsa: rsa(),
  shortRsa: rsa(1024),
  p256: ec("P-256"),
  p384: ec("P-384"),
  p521: ec("P-521"),
  ed: crypto.generateKeyPairSync("ed25519")
}
type KeyName = keyof typeof keys

const published = () =>
  Response.json({ keys: Object.entries(keys).map(([kid, k]) => ({ ...k.publicKey.export({ format: "jwk" }), kid })) })

const token = (alg: string, kid: KeyName, claims: Claims, header: Claims = {}): string => {
  const signed = segment({ alg, kid, typ: "JWT", ...header }) + "." + segment(claims)
  return signed + "." + signWith(alg, keys[kid].privateKey, Buffer.from(signed)).toString("base64url")
}

const seconds = (fromNow: number) => Math.floor(Date.now() / 1000) + fromNow
const claims = () => ({ iss: "https://issuer.example", aud: "client", sub: "u1", exp: seconds(3600) })
const options: VerifyOptions = {
  algorithms: ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"],
  issuer: "https://issuer.example",
  audience: "client",
  required: ["exp", "sub"]
}

const verdict = async (jws: string, o = options) =>
  (await Effect.runPromise(Effect.result(new JWKS(JWKS_URL, async () => published()).verify(jws, o))))._tag

describe("a token", () => {
  test.each<[string, KeyName]>([
    ["RS256", "rsa"],
    ["RS384", "rsa"],
    ["RS512", "rsa"],
    ["PS256", "rsa"],
    ["PS384", "rsa"],
    ["PS512", "rsa"],
    ["ES256", "p256"],
    ["ES384", "p384"],
    ["ES512", "p521"],
    ["EdDSA", "ed"]
  ])("signed with %s is accepted, and refused once its claims change", async (alg, kid) => {
    const good = token(alg, kid, claims())
    expect(await verdict(good)).toBe("Success")
    const [header, , signature] = good.split(".")
    expect(await verdict([header, segment({ ...claims(), sub: "admin" }), signature].join("."))).toBe("Failure")
  })

  test.each<[string, Claims]>([
    ["an audience list naming us", { aud: ["other", "client"] }],
    ["a start that has passed", { nbf: seconds(-60) }]
  ])("with %s is accepted", async (_, change) => {
    expect(await verdict(token("RS256", "rsa", withClaims(claims(), change)))).toBe("Success")
  })

  test.each<[string, Claims]>([
    ["expired", { exp: seconds(-60) }],
    ["with an expiry that is not a number", { exp: "soon" }],
    ["with no expiry", { exp: undefined }],
    ["that has not started", { nbf: seconds(60) }],
    ["from another issuer", { iss: "https://evil.example" }],
    ["for another audience", { aud: ["other"] }],
    ["with no subject", { sub: undefined }]
  ])("%s is refused", async (_, change) => {
    expect(await verdict(token("RS256", "rsa", withClaims(claims(), change)))).toBe("Failure")
  })

  test("is refused when its algorithm is not allowed, its header is critical, or its key is short", async () => {
    expect(await verdict(token("RS256", "rsa", claims()), { ...options, algorithms: ["ES256"] })).toBe("Failure")
    expect(await verdict(token("RS256", "rsa", claims(), { crit: ["exp"] }))).toBe("Failure")
    expect(await verdict(token("RS256", "shortRsa", claims()))).toBe("Failure")
  })

  const good = segment(claims())
  test.each([
    "",
    "..",
    "a.b.c",
    segment({ alg: "none" }) + "." + good + ".",
    segment({ alg: "EdDSA", kid: "ed" }) + "." + good + "." + segment("x"),
    segment({ alg: "HS256", kid: "ed" }) + "." + good + "." + segment("x"),
    segment({ alg: "ES256", kid: "ed" }) + "." + segment([]) + "." + segment("x".repeat(64)),
    segment({ alg: 1, kid: [] }) + "." + segment(null) + "." + segment("x"),
    segment({ alg: "EdDSA", kid: "unknown" }) + "." + good + "." + segment("x")
  ])("that nobody signed is refused, whole or with a byte changed: %p", async (jws) => {
    for (let i = 0; i < 20; i++) {
      expect(await verdict(jws)).toBe("Failure")
      const bytes = Buffer.from(jws)
      if (bytes.length > 0) bytes[crypto.randomInt(bytes.length)] = crypto.randomInt(256)
      expect(await verdict(bytes.toString("latin1"))).toBe("Failure")
    }
  })
})

/** A key endpoint that answers 503 while down, counting what it is asked. */
const keyEndpoint = (down = false) => {
  const e = {
    down,
    asked: 0,
    fetch: async (): Promise<Response> => {
      e.asked++
      await Bun.sleep(5)
      return e.down ? new Response(null, { status: 503 }) : published()
    }
  }
  return { e, set: new JWKS(JWKS_URL, e.fetch) }
}

/** How many of 16 callers asking together get a key. */
const found = async (set: JWKS, kid: string) => {
  const ask = () => Effect.runPromise(Effect.result(set.candidates(kid)))
  const results = await Promise.all(Array.from({ length: 16 }, ask))
  return results.filter((r) => r._tag === "Success" && r.success.length > 0).length
}

describe("the key endpoint", () => {
  test("is asked once by many callers, and not again until the wait after a failure is over", async () => {
    const { e, set } = keyEndpoint(true)
    expect([await found(set, "ed"), e.asked]).toEqual([0, 1])
    e.down = false
    set.failed = Date.now() - JWKS_RETRY_WAIT_MS + 1000
    expect([await found(set, "ed"), e.asked]).toEqual([0, 1])
    set.failed = Date.now() - JWKS_RETRY_WAIT_MS - 1000
    expect([await found(set, "ed"), e.asked]).toEqual([16, 2])
  })

  test.each([
    ["stale keys keep working", "ed", 11 * 60_000, 16],
    ["an unknown key is looked up once", "made-up", 60_000, 0]
  ])("while it is down, %s", async (_, kid, age, want) => {
    const { e, set } = keyEndpoint()
    await found(set, "ed")
    e.down = true
    set.fetched = Date.now() - age
    expect([await found(set, kid), e.asked]).toEqual([want, 2])
  })

  test("a caller leaving costs the others nothing", async () => {
    const { e, set } = keyEndpoint()
    const fiber = Effect.runFork(set.candidates("ed"))
    await Bun.sleep(1)
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect([await found(set, "ed"), e.asked]).toEqual([16, 1])
  })

  test("is given up on when it hangs", async () => {
    const hang = (_: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("timed out")))
      })
    const set = new JWKS(JWKS_URL, hang)
    set.fetchLimitMs = 50
    expect(await found(set, "ed")).toBe(0)
  }, 5000)

  test.each(["null", '{"keys":[]}'])("answering %p has answered, with no keys", async (body) => {
    const set = new JWKS(JWKS_URL, async () => new Response(body))
    expect([await found(set, "ed"), set.failed]).toEqual([0, 0])
    expect(set.fetched).toBeGreaterThan(0)
  })
})
