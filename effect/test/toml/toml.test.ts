// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  parse,
  parseDocument,
  quote,
  sortedKeys,
  TomlDocument,
  TomlError,
  type TomlTable,
  value
} from "../../src/toml/Toml.ts"
import { REPO } from "../fixture.ts"

/** What encoding/json would make of a parsed value, to compare with Bun.TOML.parse output. */
const normalize = (v: unknown): unknown =>
  JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? Number(x) : x)))

const ok = (r: TomlTable | TomlError): TomlTable => {
  if (r instanceof TomlError) throw new Error(r.message)
  return r
}

const cases = JSON.parse(readFileSync(join(REPO, "internal/toml/testdata/cases.json"), "utf8")) as Array<{
  doc: string
  parsed: unknown
}>

describe("toml", () => {
  test.each(cases.map((c, i) => [i, c] as const))("matches Bun, case %d", (_i, c) => {
    expect(normalize(ok(parse(c.doc)))).toEqual(c.parsed)
  })

  test.each(["a = ", "a = 1\na = 2", "[t]\n[t]", 'a = "unterminated', "a = [1, 2", "a = 1 b = 2", 'a = "\\q"'])(
    "rejects %j",
    (doc) => {
      expect(parse(doc)).toBeInstanceOf(TomlError)
    }
  )

  test("errors name the line", () => {
    const r = parse("a = 1\n\nb = 1 c")
    expect(r).toBeInstanceOf(TomlError)
    expect((r as TomlError).message).toBe("line 3: expected the end of the line")
    expect((parse("[t]\n[t]") as TomlError).message).toBe("line 2: table t is defined twice")
    expect((parse("a = 0x") as TomlError).message).toBe("line 1: invalid number 0x")
    // Go prints the first byte after the backslash with %c.
    expect((parse('a = "\\q"') as TomlError).message).toBe("line 1: invalid escape \\q")
    expect((parse('a = "\\é"') as TomlError).message).toBe("line 1: invalid escape \\\u00c3")
    expect((parse('a = "\\😀"') as TomlError).message).toBe("line 1: invalid escape \\\u00f0")
  })

  // parseDocument keeps the order keys first appear in, through dotted keys,
  // table headers, arrays of tables and inline tables.
  test("document key order", () => {
    const d = parseDocument("z = 1\na.y = 2\na.b = 3\n[c]\nq = 1\np = { m = 1, l = 2 }\n[a]\nx = 4\n[[t]]\nk = 1\n")
    if (!(d instanceof TomlDocument)) throw new Error(d.message)
    const a = d.root["a"] as TomlTable
    const c = d.root["c"] as TomlTable
    const t = d.root["t"] as Array<TomlTable>
    expect(d.keys(d.root)).toEqual(["z", "a", "c", "t"])
    expect(d.keys(a)).toEqual(["y", "b", "x"])
    expect(d.keys(c)).toEqual(["q", "p"])
    expect(d.keys(c["p"] as TomlTable)).toEqual(["m", "l"])
    expect(d.keys(t[0]!)).toEqual(["k"])
  })

  test("integer-like keys keep source order, unlike a JavaScript object", () => {
    const d = parseDocument("b = 1\n2 = 2\n1 = 3\n")
    if (!(d instanceof TomlDocument)) throw new Error(d.message)
    expect(d.keys(d.root)).toEqual(["b", "2", "1"])
  })

  test("integers and floats stay apart", () => {
    const r = ok(parse("i = 15\nf = 15.0\nh = 0xff\nb = 0b101\nbig = 9223372036854775807\ne = 1e3\nu = 1_000"))
    expect(r).toEqual({ i: 15n, f: 15, h: 255n, b: 5n, big: 9223372036854775807n, e: 1000, u: 1000n })
    expect(parse("x = 9223372036854775808")).toBeInstanceOf(TomlError)
    // As in Go: "o" is not a number character, so octal does not parse.
    expect(parse("x = 0o17")).toBeInstanceOf(TomlError)
    expect(ok(parse("x = inf\ny = -inf\nz = nan"))).toEqual({ x: Infinity, y: -Infinity, z: NaN })
  })

  test("__proto__ is an ordinary key", () => {
    const r = ok(parse('__proto__ = "x"\n[constructor]\na = 1'))
    expect(Object.keys(r)).toEqual(["__proto__", "constructor"])
    expect(r["__proto__"]).toBe("x")
  })

  test("strings", () => {
    const r = ok(
      parse('a = "\\u00e9\\U0001F600\\e"\nb = """\nx\\\n   y"""""\nc = \'\'\'\nraw \\n\'\'\'\'\nd = \'lit\'')
    )
    expect(r).toEqual({ a: "é😀\x1b", b: 'xy""', c: "raw \\n'", d: "lit" })
    expect(parse('a = "\\uD800"')).toBeInstanceOf(TomlError)
  })

  test("quote and value", () => {
    expect(quote('a"b\\c\nd\te\rf\x01\x7fé')).toBe('"a\\"b\\\\c\\nd\\te\\rf\\u0001\\u007Fé"')
    expect(value("s")).toBe('"s"')
    expect(value(true)).toBe("true")
    expect(value(42n)).toBe("42")
    expect(value(15)).toBe("15.0")
    expect(value(0.75)).toBe("0.75")
    expect(value(1e15)).toBe("1e+15")
    expect(value(1234567.5)).toBe("1.2345675e+06")
    expect(value(0.00001)).toBe("1e-05")
    expect(value(0.0001)).toBe("0.0001")
    expect(value(["a", "b"])).toBe('["a", "b"]')
    expect(value([1n, 2.5])).toBe("[1, 2.5]")
  })

  test("sortedKeys is byte order", () => {
    expect(sortedKeys({ b: 1, a: 2, B: 3, é: 4, z: 5 })).toEqual(["B", "a", "b", "z", "é"])
  })
})
