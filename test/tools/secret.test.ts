// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Cutting a secret out of what a server says: every form of it, and never slowly. */
import { expect, test } from "bun:test"
import { expectWorkLike } from "../growth.ts"
import { MAX_LAYERS, withoutSecret } from "../../src/tools/secret.ts"

const MARK = "[the secret]"
/** Quotes, backslashes and slashes, which JSON writes another way. */
const ODD = ["pa", 'ss"wo\\rd/', "9f"].join("")
const coded = (text: string) => Array.from(text, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")).join("")
const layered = (text: string, layers: number): string =>
  layers === 0 ? text : layered(JSON.stringify(text).slice(1, -1), layers - 1)

test("a secret is found as it is, and as JSON writes it, also inside other JSON", () => {
  const without = withoutSecret(ODD)
  for (let layers = 0; layers <= MAX_LAYERS; layers++)
    expect(without(`a "${layered(ODD, layers)}" \\ b`)).toBe(`a "${MARK}" \\ b`)
  for (const form of [coded(ODD), coded(ODD).toUpperCase().replaceAll("\\U", "\\u"), ODD.replaceAll("/", "\\/")])
    expect(without(`${form}, ${form}`)).toBe(`${MARK}, ${MARK}`)
  expect(without(coded("pa") + ODD.slice(2))).toBe(MARK)
  for (const text of ["", ODD.slice(1), ODD.slice(0, -1), "\\", "\\u00", '\\"', "\\u12g4 \\n é 😀"])
    expect(without(text)).toBe(text)
  expect(withoutSecret("short")("short")).toBe("short")
})

test("a secret beside or across another of itself leaves nothing over", () => {
  const without = withoutSecret(["ab", "cab", "cab"].join(""))
  expect(without("xabcabcabcabcaby")).toBe(`x${MARK}y`)
  expect(without("xabcabcababcabcaby")).toBe(`x${MARK}${MARK}y`)
})

test("an all-digit secret is found where it was a number, also one too long to be kept whole", () => {
  for (const secret of ["90210" + "347", "98765432101234" + "567891234", "9".repeat(30)])
    expect(withoutSecret(secret)(String(JSON.parse(secret)))).toBe(MARK)
})

test("it finds what a plain search finds, in text made to look nearly right", () => {
  let seed = 7
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n
  const word = (n: number) => Array.from({ length: n }, () => "ab"[next(2)]).join("")
  for (let i = 0; i < 2000; i++) {
    const secret = word(6 + next(4))
    const text = word(next(60))
    const covered = Array.from(text, () => false)
    for (let at = text.indexOf(secret); at >= 0; at = text.indexOf(secret, at + 1))
      covered.fill(true, at, at + secret.length)
    const left = withoutSecret(secret)(text).replaceAll(MARK, "")
    expect(left).toBe(Array.from(text, (c, k) => (covered[k] ? "" : c)).join(""))
  }
})

test("a longer secret takes no more time, whatever the text", async () => {
  const size = 1 << 20
  const fill = (part: string) => part.repeat(Math.ceil(size / part.length)).slice(0, size)
  const a = (n: number) => "a".repeat(n)
  const slashes = (n: number) => "\\".repeat(n)
  for (const hostile of [
    (n: number) => [a(n - 1) + "b", fill("a")],
    (n: number) => [a(n - 1) + "b", fill(a(n - 2) + "b")],
    (n: number) => [a(n / 2 - 1) + "b" + a(n / 2), fill(a(n - 1) + "b")],
    (n: number) => [a(n - 1) + "b", fill("\\u0061")],
    (n: number) => [slashes(n - 1) + "x", fill("\\")],
    (n: number) => [slashes(n - 1) + "x", fill("\\u005c")],
    (n: number) => [a(n), fill("a")],
    (n: number) => [a(n), fill(a(n) + " ")]
  ] as ReadonlyArray<(n: number) => [string, string]>) {
    const [short, long] = [hostile(128), hostile(4096)]
    const cut = ([secret, text]: [string, string]) => withoutSecret(secret)(text)
    await expectWorkLike(
      () => cut(short),
      () => cut(long)
    )
  }
})
