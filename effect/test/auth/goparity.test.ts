// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Where the auth package leans on Go's standard library and JS differs: net/mail's domain literals
 * (net.ParseIP), strings.ToLower and strings.EqualFold (simple case mapping), and json.Decoder
 * (the first value, trailing bytes ignored). The expected values are what Go 1.25 gives.
 */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { parseAccess } from "../../src/auth/access.ts"
import { parseEmail } from "../../src/auth/email.ts"
import { decodeFirst } from "../../src/auth/godecode.ts"
import { JWKS } from "../../src/auth/jwt.ts"
import { validEmail } from "../../src/auth/policy.ts"
import { goEqualFold, goToLower } from "../../src/auth/web.ts"

test.each([
  ["a@[foo]", ""],
  ["a@[]", ""],
  ["a@[IPv6:::1]", ""],
  ["a@[01.2.3.4]", ""],
  ["a@[1.2.3]", ""],
  ["a@[fe80::1%en0]", ""],
  ["a@[1.2.3.4]", "a@[1.2.3.4]"],
  ["a@[::1]", "a@[::1]"],
  ["A@[::FFFF:1.2.3.4]", "a@[::ffff:1.2.3.4]"],
  ["İ@x.com", "i@x.com"],
  ["AΣ@x.com", "aσ@x.com"],
  ["K@x.com", "k@x.com"]
])("validEmail(%p) is %p", (s, want) => {
  expect(validEmail(s)).toBe(want)
})

test("goToLower maps code points one to one", () => {
  expect(goToLower("ABC")).toBe("abc")
  expect(goToLower("İSTANBUL")).toBe("istanbul")
  expect(goToLower("ΟΣ")).toBe("οσ")
})

test("goEqualFold folds as strings.EqualFold", () => {
  expect(goEqualFold("Bob@X.com", "bob@x.com")).toBe(true)
  expect(goEqualFold("ſ", "S")).toBe(true)
  expect(goEqualFold("K", "k")).toBe(true)
  expect(goEqualFold("İ", "i")).toBe(false)
  expect(goEqualFold("a", "ab")).toBe(false)
})

test.each([
  ['{"a":1} trailing', { a: 1 }],
  ['  {"a":"}{\\""}{', { a: '}{"' }],
  ["[1,[2]]x", [1, [2]]],
  ["null", null],
  ["nullx", null],
  ["12abc", 12]
])("decodeFirst(%p) reads the first value", (text, want) => {
  expect(decodeFirst(text)).toEqual(want)
})

test.each(["", "  ", '{"a":1', "nul", "x{}", '{"a":}'])("decodeFirst(%p) fails as Decode does", (text) => {
  expect(() => decodeFirst(text)).toThrow()
})

test.each([["null"], ['{"keys":[]} and more']])("a JWKS body of %p is a fetch that worked", async (body) => {
  const set = new JWKS("https://idp.example/keys", async () => new Response(body, { status: 200 }))
  const got = await Effect.runPromise(Effect.result(set.candidates("k")))
  expect(got._tag === "Success" ? got.success.length : got.failure.message).toBe(0)
  expect(set.failed).toBe(0)
  expect(set.fetched).toBeGreaterThan(0)
})

test("ui-access.json and email-delivery.json read as Go's decoder reads them", () => {
  expect(parseEmail('{"host":"smtp.example.com","port":587} trailing')?.host).toBe("smtp.example.com")
  expect(parseEmail('{"host":"smtp.example.com"')).toBeUndefined()
  expect(parseAccess("null\n}")).toBeDefined()
  expect(parseAccess("{")).toBeUndefined()
})
