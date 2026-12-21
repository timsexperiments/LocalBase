// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/auth/jwks_outage_test.go, with the key endpoint an in-process fetch. */
import { describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { JWKS, JWKS_FETCH_LIMIT_MS, JWKS_RETRY_WAIT_MS } from "../../src/auth/jwt.ts"

/** A key endpoint that fails until good is set, counting what it's asked. */
const keyEndpoint = () => {
  const e = {
    asked: 0,
    good: false,
    fetch: async (): Promise<Response> => {
      e.asked++
      await Bun.sleep(5)
      if (!e.good) return new Response(null, { status: 503 })
      const x = Buffer.alloc(32).toString("base64url")
      return Response.json({ keys: [{ kty: "OKP", kid: "the-key", crv: "Ed25519", x }] })
    }
  }
  return e
}

const candidates = (set: JWKS, kid: string) => Effect.runPromise(Effect.result(set.candidates(kid)))

/** Asks for a key from 16 callers together. */
const callAtOnce = async (set: JWKS, kid: string) => {
  const results = await Promise.all(Array.from({ length: 16 }, () => candidates(set, kid)))
  return {
    errs: results.filter((r) => r._tag === "Failure").length,
    found: results.filter((r) => r._tag === "Success" && r.success.length > 0).length
  }
}

describe("JWKS outages", () => {
  test("a failing key endpoint is asked once", async () => {
    const e = keyEndpoint()
    const { errs } = await callAtOnce(new JWKS("https://idp.example/keys", e.fetch), "the-key")
    expect([e.asked, errs]).toEqual([1, 16])
  })

  test("keys held keep working while the endpoint fails", async () => {
    const e = keyEndpoint()
    e.good = true
    const set = new JWKS("https://idp.example/keys", e.fetch)
    expect((await candidates(set, "the-key"))._tag).toBe("Success")
    e.good = false
    e.asked = 0
    set.fetched = Date.now() - 11 * 60_000
    expect(await callAtOnce(set, "the-key")).toEqual({ errs: 0, found: 16 })
    expect(e.asked).toBe(1)
  })

  test("an unknown key waits during an outage", async () => {
    const e = keyEndpoint()
    e.good = true
    const set = new JWKS("https://idp.example/keys", e.fetch)
    await candidates(set, "the-key")
    e.good = false
    e.asked = 0
    set.fetched = Date.now() - 60_000
    expect((await callAtOnce(set, "made-up")).found).toBe(0)
    expect(e.asked).toBe(1)
  })

  test("the wait after a failure is the stated one", async () => {
    const e = keyEndpoint()
    const set = new JWKS("https://idp.example/keys", e.fetch)
    expect((await candidates(set, "the-key"))._tag).toBe("Failure")
    set.failed = Date.now() - JWKS_RETRY_WAIT_MS + 1000
    expect((await candidates(set, "the-key"))._tag).toBe("Failure")
    expect(e.asked).toBe(1)
    e.good = true
    set.failed = Date.now() - JWKS_RETRY_WAIT_MS - 1000
    const got = await candidates(set, "the-key")
    expect(got._tag === "Success" ? got.success.length : got.failure.message).toBe(1)
    expect(e.asked).toBe(2)
    expect(JWKS_RETRY_WAIT_MS).toBe(30_000)
  })

  test("a caller leaving costs the others nothing", async () => {
    const e = keyEndpoint()
    e.good = true
    const set = new JWKS("https://idp.example/keys", e.fetch)
    const fiber = Effect.runFork(set.candidates("the-key"))
    await Bun.sleep(1)
    await Effect.runPromise(Fiber.interrupt(fiber))
    const got = await candidates(set, "the-key")
    expect(got._tag === "Success" ? got.success.length : got.failure.message).toBe(1)
    expect(e.asked).toBe(1)
  })

  test("a key endpoint that hangs is given up on", async () => {
    const hang = (_: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("timed out")))
      })
    const set = new JWKS("https://idp.example/keys", hang)
    set.fetchLimitMs = 50
    const began = Date.now()
    expect((await candidates(set, "the-key"))._tag).toBe("Failure")
    expect(Date.now() - began).toBeLessThan(10_000)
    expect(JWKS_FETCH_LIMIT_MS).toBe(5000)
  })
})
