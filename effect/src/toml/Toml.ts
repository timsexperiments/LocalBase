// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The TOML subset LocalBase configuration uses (internal/toml): tables and
 * arrays of tables, dotted keys, basic and literal strings (single and
 * multi-line), integers, floats, booleans, arrays and inline tables. Dates are
 * not supported.
 *
 * Integers and floats stay apart, as they do in Go: an integer is a `bigint`
 * (int64 range), a float a `number`. Tables are null-prototype objects, so a key
 * such as `__proto__` is an ordinary key.
 */
import { Data } from "effect"

export type TomlValue = string | bigint | number | boolean | TomlArray | TomlTable
export interface TomlArray extends Array<TomlValue> {}
export interface TomlTable {
  [key: string]: TomlValue
}

/** A document that does not parse. The message reads `line N: …`, as Go's does. */
export class TomlError extends Data.TaggedError("TomlError")<{
  readonly line: number
  readonly reason: string
  readonly message: string
}> {}

/** A parsed document that remembers the order keys first appear in. */
export class TomlDocument {
  constructor(
    readonly root: TomlTable,
    private readonly order: WeakMap<TomlTable, Array<string>>
  ) {}

  /** A table's keys in the order they first appear in the source. */
  keys(table: TomlTable): ReadonlyArray<string> {
    return this.order.get(table) ?? []
  }
}

/** Decodes a document into nested values. */
export const parse = (src: string): TomlTable | TomlError => {
  const r = parseDocument(src)
  return r instanceof TomlError ? r : r.root
}

/** `parse` that keeps key order. */
export const parseDocument = (src: string): TomlDocument | TomlError => {
  const p = new Parser(src)
  try {
    p.document()
  } catch (e) {
    if (e instanceof Fail)
      return new TomlError({ line: e.line, reason: e.reason, message: `line ${e.line}: ${e.reason}` })
    throw e
  }
  return new TomlDocument(p.root, p.order)
}

/** Internal control flow only: never escapes `parseDocument`. */
class Fail {
  constructor(
    readonly line: number,
    readonly reason: string
  ) {}
}

const newTable = (): TomlTable => Object.create(null) as TomlTable // null prototype: any key is data

const isTable = (v: TomlValue | undefined): v is TomlTable => typeof v === "object" && v !== null && !Array.isArray(v)

const has = (t: TomlTable, k: string) => Object.prototype.hasOwnProperty.call(t, k)

const isBare = (c: string) =>
  (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || c === "_" || c === "-"

const NUMBER_CHARS = "+-0123456789._eExabcdfinABCDF"
const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n
const DIGITS: Record<string, RegExp> = { x: /^[0-9a-fA-F]+$/, o: /^[0-7]+$/, b: /^[01]+$/, d: /^[0-9]+$/ }
// Go's strconv.ParseFloat for the decimal forms that reach it.
const FLOAT = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/

class Parser {
  pos = 0
  line = 1
  readonly root: TomlTable = newTable()
  cur: TomlTable = this.root
  readonly defined = new Set<string>()
  readonly order = new WeakMap<TomlTable, Array<string>>()

  constructor(readonly src: string) {}

  fail(reason: string): never {
    throw new Fail(this.line, reason)
  }

  set(t: TomlTable, k: string, v: TomlValue) {
    this.note(t, k)
    t[k] = v
  }

  note(t: TomlTable, k: string) {
    const keys = this.order.get(t)
    if (keys === undefined) this.order.set(t, [k])
    else keys.push(k)
  }

  eof() {
    return this.pos >= this.src.length
  }

  peek() {
    return this.eof() ? "" : this.src[this.pos]!
  }

  startsWith(s: string, at = this.pos) {
    return this.src.startsWith(s, at)
  }

  skipSpace() {
    while (!this.eof() && (this.peek() === " " || this.peek() === "\t")) this.pos++
  }

  skipBlank() {
    while (!this.eof()) {
      const c = this.peek()
      if (c === " " || c === "\t" || c === "\r") this.pos++
      else if (c === "\n") {
        this.pos++
        this.line++
      } else if (c === "#") {
        while (!this.eof() && this.peek() !== "\n") this.pos++
      } else return
    }
  }

  endOfLine() {
    this.skipSpace()
    if (this.peek() === "#") while (!this.eof() && this.peek() !== "\n") this.pos++
    if (this.peek() === "\r") this.pos++
    if (this.eof()) return
    if (this.peek() !== "\n") this.fail("expected the end of the line")
  }

  document() {
    for (;;) {
      this.skipBlank()
      if (this.eof()) return
      if (this.peek() === "[") this.tableHeader()
      else this.keyValue(this.cur)
      this.endOfLine()
    }
  }

  tableHeader() {
    this.pos++
    const array = this.peek() === "["
    if (array) this.pos++
    this.skipSpace()
    const keys = this.key()
    this.skipSpace()
    if (this.peek() !== "]") this.fail("expected ]")
    this.pos++
    if (array) {
      if (this.peek() !== "]") this.fail("expected ]]")
      this.pos++
    }
    let parent = this.root
    for (const k of keys.slice(0, -1)) parent = this.descend(parent, k)
    const last = keys[keys.length - 1]!
    if (array) {
      const existing = has(parent, last) ? parent[last] : []
      if (!Array.isArray(existing)) this.fail(`${last} is not an array of tables`)
      const t = newTable()
      if (!has(parent, last)) this.note(parent, last)
      parent[last] = [...existing, t]
      this.cur = t
      return
    }
    const name = keys.join(".")
    if (this.defined.has(name)) this.fail(`table ${name} is defined twice`)
    this.defined.add(name)
    const v = has(parent, last) ? parent[last] : undefined
    if (v === undefined) {
      const t = newTable()
      this.set(parent, last, t)
      this.cur = t
    } else if (isTable(v)) this.cur = v
    else this.fail(`${name} is already a value`)
  }

  /** The table at key k, created if missing, or the last table of an array of tables. */
  descend(t: TomlTable, k: string): TomlTable {
    const v = has(t, k) ? t[k] : undefined
    if (v === undefined) {
      const n = newTable()
      this.set(t, k, n)
      return n
    }
    if (isTable(v)) return v
    if (Array.isArray(v) && v.length > 0) {
      const lastItem = v[v.length - 1]
      if (isTable(lastItem)) return lastItem
    }
    return this.fail(`${k} is already a value`)
  }

  key(): Array<string> {
    const keys: Array<string> = []
    for (;;) {
      this.skipSpace()
      const c = this.peek()
      let k: string
      if (c === '"') k = this.basicString()
      else if (c === "'") k = this.literalString()
      else if (c !== "" && isBare(c)) {
        const start = this.pos
        while (!this.eof() && isBare(this.peek())) this.pos++
        k = this.src.slice(start, this.pos)
      } else return this.fail("expected a key")
      keys.push(k)
      this.skipSpace()
      if (this.peek() !== ".") return keys
      this.pos++
    }
  }

  keyValue(into: TomlTable) {
    const keys = this.key()
    this.skipSpace()
    if (this.peek() !== "=") this.fail("expected =")
    this.pos++
    this.skipSpace()
    const v = this.value()
    let t = into
    for (const k of keys.slice(0, -1)) t = this.descend(t, k)
    const last = keys[keys.length - 1]!
    if (has(t, last)) this.fail(`duplicate key ${keys.join(".")}`)
    this.set(t, last, v)
  }

  value(): TomlValue {
    const c = this.peek()
    if (c === '"') return this.startsWith('"""') ? this.multilineBasic() : this.basicString()
    if (c === "'") return this.startsWith("'''") ? this.multilineLiteral() : this.literalString()
    if (c === "[") return this.array()
    if (c === "{") return this.inlineTable()
    if (this.startsWith("true")) {
      this.pos += 4
      return true
    }
    if (this.startsWith("false")) {
      this.pos += 5
      return false
    }
    return this.number()
  }

  number(): bigint | number {
    const start = this.pos
    while (!this.eof() && NUMBER_CHARS.includes(this.peek())) this.pos++
    const raw = this.src.slice(start, this.pos)
    if (raw === "") this.fail("expected a value")
    const clean = raw.replaceAll("_", "")
    const unsigned = clean.replace(/^[+-]+/, "")
    if (unsigned === "inf") return clean.startsWith("-") ? -Infinity : Infinity
    if (unsigned === "nan") return NaN
    const invalid = () => this.fail(`invalid number ${raw}`)
    const prefix = clean.slice(0, 2)
    if (prefix === "0x" || prefix === "0o" || prefix === "0b") {
      return this.integer(clean.slice(2), prefix[1]!) ?? invalid()
    }
    if (!/[.eE]/.test(clean)) return this.integer(clean, "d") ?? invalid()
    if (!FLOAT.test(clean)) return invalid()
    const f = Number(clean)
    return Number.isFinite(f) ? f : invalid()
  }

  /** Go's strconv.ParseInt(s, base, 64): an optional sign, then digits. */
  integer(s: string, base: string): bigint | undefined {
    const negative = s.startsWith("-")
    const digits = s.startsWith("-") || s.startsWith("+") ? s.slice(1) : s
    if (!DIGITS[base]!.test(digits)) return undefined
    const magnitude = BigInt(base === "d" ? digits : `0${base}${digits}`)
    const n = negative ? -magnitude : magnitude
    return n < INT64_MIN || n > INT64_MAX ? undefined : n
  }

  escape(): string {
    this.pos++ // backslash
    if (this.eof()) this.fail("unterminated escape")
    const c = this.peek()
    this.pos++
    switch (c) {
      case "b":
        return "\b"
      case "t":
        return "\t"
      case "n":
        return "\n"
      case "f":
        return "\f"
      case "r":
        return "\r"
      case "e":
        return "\x1b"
      case '"':
        return '"'
      case "\\":
        return "\\"
      case "u":
      case "U": {
        const n = c === "U" ? 8 : 4
        const hex = this.src.slice(this.pos, this.pos + n)
        if (hex.length < n || !/^[0-9a-fA-F]+$/.test(hex)) this.fail("invalid unicode escape")
        const r = parseInt(hex, 16)
        if (r > 0x10ffff || (r >= 0xd800 && r <= 0xdfff)) this.fail("invalid unicode escape")
        this.pos += n
        return String.fromCodePoint(r)
      }
      default: {
        // Go prints the first UTF-8 byte of what follows with %c, so \é reads \Ã.
        const first = new TextEncoder().encode(String.fromCodePoint(this.src.codePointAt(this.pos - 1) ?? 0))[0] ?? 0
        return this.fail(`invalid escape \\${String.fromCharCode(first)}`)
      }
    }
  }

  basicString(): string {
    this.pos++
    let out = ""
    for (;;) {
      if (this.eof() || this.peek() === "\n") this.fail("unterminated string")
      const c = this.peek()
      if (c === '"') {
        this.pos++
        return out
      }
      if (c === "\\") out += this.escape()
      else {
        out += c
        this.pos++
      }
    }
  }

  literalString(): string {
    this.pos++
    let end = this.pos
    while (end < this.src.length && this.src[end] !== "'" && this.src[end] !== "\n") end++
    if (end >= this.src.length || this.src[end] !== "'") this.fail("unterminated string")
    const s = this.src.slice(this.pos, end)
    this.pos = end + 1
    return s
  }

  /** Skips the newline right after an opening triple quote. */
  skipOpeningNewline() {
    if (this.startsWith("\r\n")) {
      this.pos += 2
      this.line++
    } else if (this.peek() === "\n") {
      this.pos++
      this.line++
    }
  }

  multilineBasic(): string {
    this.pos += 3
    this.skipOpeningNewline()
    let out = ""
    for (;;) {
      if (this.eof()) this.fail("unterminated string")
      if (this.startsWith('"""')) {
        this.pos += 3
        while (this.peek() === '"') {
          // up to two quotes may close the content
          out += '"'
          this.pos++
        }
        return out
      }
      const c = this.peek()
      if (c === "\\") {
        // A line-ending backslash trims the newline and leading space.
        const trimmed = this.src.slice(this.pos + 1).replace(/^[ \t]+/, "")
        if (trimmed.startsWith("\n") || trimmed.startsWith("\r\n")) {
          this.pos++
          while (!this.eof() && " \t\r\n".includes(this.peek())) {
            if (this.peek() === "\n") this.line++
            this.pos++
          }
          continue
        }
        out += this.escape()
        continue
      }
      if (c === "\n") this.line++
      out += c
      this.pos++
    }
  }

  multilineLiteral(): string {
    this.pos += 3
    this.skipOpeningNewline()
    let end = this.src.indexOf("'''", this.pos)
    if (end < 0) this.fail("unterminated string")
    end -= this.pos
    while (this.startsWith("'''", this.pos + end + 1) && end + 1 <= this.src.length - this.pos - 3) end++
    const s = this.src.slice(this.pos, this.pos + end)
    this.line += s.split("\n").length - 1
    this.pos += end + 3
    return s
  }

  array(): TomlArray {
    this.pos++
    const out: TomlArray = []
    for (;;) {
      this.skipBlank()
      if (this.peek() === "]") {
        this.pos++
        return out
      }
      out.push(this.value())
      this.skipBlank()
      const c = this.peek()
      if (c === ",") this.pos++
      else if (c === "]") {
        this.pos++
        return out
      } else this.fail("expected , or ] in an array")
    }
  }

  inlineTable(): TomlTable {
    this.pos++
    const out = newTable()
    this.skipSpace()
    if (this.peek() === "}") {
      this.pos++
      return out
    }
    for (;;) {
      this.skipSpace()
      this.keyValue(out)
      this.skipSpace()
      const c = this.peek()
      if (c === ",") this.pos++
      else if (c === "}") {
        this.pos++
        return out
      } else this.fail("expected , or } in an inline table")
    }
  }
}

// --- writing ----------------------------------------------------------------

/** Encodes a basic string. */
export const quote = (s: string): string => {
  let out = '"'
  for (const ch of s) {
    switch (ch) {
      case '"':
        out += '\\"'
        break
      case "\\":
        out += "\\\\"
        break
      case "\n":
        out += "\\n"
        break
      case "\t":
        out += "\\t"
        break
      case "\r":
        out += "\\r"
        break
      default: {
        const r = ch.codePointAt(0)!
        if (r < 0x20 || r === 0x7f) out += "\\u" + r.toString(16).toUpperCase().padStart(4, "0")
        else if (r >= 0xd800 && r <= 0xdfff)
          out += "�" // a lone surrogate: Go ranges yield U+FFFD
        else out += ch
      }
    }
  }
  return out + '"'
}

/** Go's strconv.FormatFloat(f, 'g', -1, 64): shortest digits, %e when the exponent is below -4 or from 6. */
const formatFloatG = (f: number): string => {
  if (Number.isNaN(f)) return "NaN"
  if (f === Infinity) return "+Inf"
  if (f === -Infinity) return "-Inf"
  // toExponential always gives one "e", so the split has exactly two parts.
  const [mantissa, e] = f.toExponential().split("e") as [string, string]
  const x = Number(e)
  if (x < -4 || x >= 6) return `${mantissa}e${x < 0 ? "-" : "+"}${String(Math.abs(x)).padStart(2, "0")}`
  const digits = mantissa.replace("-", "").replace(".", "").length
  return f.toFixed(Math.max(0, digits - 1 - x))
}

/** Encodes a scalar or an array of scalars. A `bigint` is an integer, a `number` a float. */
export const value = (v: unknown): string => {
  if (typeof v === "string") return quote(v)
  if (typeof v === "boolean") return String(v)
  if (typeof v === "bigint") return v.toString()
  if (typeof v === "number") {
    if (Object.is(v, -0)) return "-0.0"
    if (Number.isInteger(v) && Math.abs(v) < 1e15) return v.toFixed(1)
    return formatFloatG(v)
  }
  if (Array.isArray(v)) return "[" + v.map(value).join(", ") + "]"
  return quote(String(v))
}

/** A table's keys in byte order (Go's sort.Strings). */
export const sortedKeys = (t: object): Array<string> => Object.keys(t).sort(compareBytes)

const encoder = new TextEncoder()
/** Compares as Go compares strings: by UTF-8 bytes. */
export const compareBytes = (a: string, b: string): number => {
  const x = encoder.encode(a)
  const y = encoder.encode(b)
  const n = Math.min(x.length, y.length)
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return x[i]! - y[i]!
  return x.length - y.length
}
