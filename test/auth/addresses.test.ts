// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** How addresses are compared: domain literals and case folding decide who matches whom. */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { parseAccess } from "../../src/auth/access.ts"
import { parseEmail } from "../../src/auth/email.ts"
import { JWKS } from "../../src/auth/jwt.ts"
import { validEmail } from "../../src/auth/policy.ts"
import { equalFold, toLower } from "../../src/auth/web.ts"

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

test("toLower maps code points one to one", () => {
  expect(toLower("ABC")).toBe("abc")
  expect(toLower("İSTANBUL")).toBe("istanbul")
  expect(toLower("ΟΣ")).toBe("οσ")
})

test("equalFold compares without regard to case", () => {
  expect(equalFold("Bob@X.com", "bob@x.com")).toBe(true)
  expect(equalFold("ſ", "S")).toBe(true)
  expect(equalFold("K", "k")).toBe(true)
  expect(equalFold("İ", "i")).toBe(false)
  expect(equalFold("a", "ab")).toBe(false)
})

test.each([["null"], ['{"keys":[]}']])("a JWKS body of %p is a fetch that worked", async (body) => {
  const set = new JWKS("https://idp.example/keys", async () => new Response(body, { status: 200 }))
  const got = await Effect.runPromise(Effect.result(set.candidates("k")))
  expect(got._tag === "Success" ? got.success.length : got.failure.message).toBe(0)
  expect(set.failed).toBe(0)
  expect(set.fetched).toBeGreaterThan(0)
})

test("ui-access.json and email-delivery.json with anything after the document are refused", () => {
  expect(parseEmail('{"host":"smtp.example.com","port":587} trailing')).toBeUndefined()
  expect(parseEmail('{"host":"smtp.example.com"')).toBeUndefined()
  expect(parseAccess("null\n}")).toBeUndefined()
  expect(parseAccess("{")).toBeUndefined()
})
