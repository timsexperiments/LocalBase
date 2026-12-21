// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/termsafe/termsafe_test.go
import { expect, test } from "bun:test"
import { goQuote, printable, printableASCII } from "../../src/termsafe/termsafe.ts"

test.each([
  ["", ""],
  ["plain text, with 'quotes'", "plain text, with 'quotes'"],
  ["https://id.example.com/a?b", "https://id.example.com/a?b"],
  ["日本語 and émoji 🙂", "日本語 and émoji 🙂"],
  ["a literal \\x1b stays", "a literal \\x1b stays"],
  ["erase\x1b[2K", "erase\\x1b[2K"],
  ["two\nlines", "two\\nlines"],
  ["back\rover", "back\\x0dover"],
  ["tab\there", "tab\\x09here"],
  ["del\x7f", "del\\x7f"],
  ["nul\x00", "nul\\x00"],
  ["c1\u009b1A", "c1\\x9b1A"],
  ["reversed‮gnp.exe", "reversed\\u202egnp.exe"],
  ["isolate⁦x", "isolate\\u2066x"],
  ["hidden​space", "hidden\\u200bspace"],
  ["line sep", "line\\u2028sep"],
  ["para sep", "para\\u2029sep"]
])("printable(%p)", (input, want) => {
  expect(printable(input)).toBe(want)
})

test("invalid UTF-8 shows byte by byte", () => {
  const bytes = new Uint8Array([...new TextEncoder().encode("not utf-8 "), 0xff, 0x9b])
  expect(printable(bytes)).toBe("not utf-8 \\xff\\x9b")
  expect(printable(new TextEncoder().encode("erase\x1b[2K 🙂"))).toBe("erase\\x1b[2K 🙂")
  expect(printable(new Uint8Array([0xc2, 0x9b]))).toBe("\\x9b")
})

test("a lone surrogate in a string is escaped", () => {
  expect(printable("a\ud800b")).toBe("a\\ud800b")
})

// Whatever goes in, nothing that acts on a terminal comes out.
test("printable leaves nothing that acts on a terminal", () => {
  let all = ""
  for (let cp = 0; cp <= 0x2ffff; cp++) {
    if (cp < 0xd800 || cp > 0xdfff) all += String.fromCodePoint(cp)
  }
  const bad = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u
  expect(bad.test(printable(all))).toBe(false)
})

test.each([
  ["https://accounts.example.com", "https://accounts.example.com"],
  ["https://аccounts.example.com", "https://\\u0430ccounts.example.com"],
  ["smtp.\u{1f642}.example", "smtp.\\U0001f642.example"],
  ["two\nlines", "two\\nlines"],
  ["erase\x1b[2K", "erase\\x1b[2K"]
])("printableASCII(%p)", (input, want) => {
  expect(printableASCII(input)).toBe(want)
})

// strconv.Quote's output, as Go's %q writes it.
test.each([
  ["0.0.0.0", '"0.0.0.0"'],
  ['a"b\\c', '"a\\"b\\\\c"'],
  ["\x07\b\f\n\r\t\v", '"\\a\\b\\f\\n\\r\\t\\v"'],
  ["\x01\x7f", '"\\x01\\x7f"'],
  ["\u0085\u00a0\u2028\u200b", '"\\u0085\\u00a0\\u2028\\u200b"'],
  ["\u{e0001}", '"\\U000e0001"'],
  ["héllo 世界 😀", '"héllo 世界 😀"']
])("goQuote(%j)", (input, want) => {
  expect(goQuote(input)).toBe(want)
})
