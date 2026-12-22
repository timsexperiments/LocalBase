// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * JSON for stored records: typed decoding (case-insensitive keys, unknown keys ignored, nil lists
 * apart from empty ones) and encoding with fixed field order, omitted empty fields and escaped
 * HTML characters.
 */
import { wellFormedString } from "../structuredoutput/json.ts"
import { quoted } from "../termsafe/termsafe.ts"
import { compareBytes } from "../shared/order.ts"

// ---- the tree ----------------------------------------------------------------------------------

export type JValue =
  | { readonly t: "object"; readonly entries: ReadonlyArray<readonly [string, JValue]> }
  | { readonly t: "array"; readonly items: ReadonlyArray<JValue> }
  | { readonly t: "string"; readonly v: string }
  | { readonly t: "number"; readonly text: string }
  | { readonly t: "bool"; readonly v: boolean }
  | { readonly t: "null" }

export class JsonError extends Error {
  override readonly name = "JsonError"
}

const MAX_NESTING = 10000

const quoteChar = (c: number): string => {
  if (c === 0x27) return "'\\''"
  if (c === 0x22) return "'\"'"
  return "'" + quotedRune(c) + "'"
}

const NAMED: Readonly<Record<number, string>> = {
  0x07: "\\a",
  0x08: "\\b",
  0x0c: "\\f",
  0x0a: "\\n",
  0x0d: "\\r",
  0x09: "\\t",
  0x0b: "\\v",
  0x5c: "\\\\"
}

const quotedRune = (r: number): string => {
  const named = NAMED[r]
  if (named !== undefined) return named
  if (r < 0x20 || r === 0x7f) return "\\x" + r.toString(16).padStart(2, "0")
  if ((r >= 0x80 && r <= 0xa0) || r === 0xad) return "\\u" + r.toString(16).padStart(4, "0")
  return String.fromCharCode(r)
}

const utf8 = new TextDecoder("utf-8")
const encoder = new TextEncoder()

class Parser {
  i = 0
  constructor(readonly b: Uint8Array) {}

  fail(msg: string): never {
    throw new JsonError(msg)
  }
  eof(): never {
    return this.fail("unexpected end of JSON input")
  }
  invalid(context: string): never {
    return this.fail(`invalid character ${quoteChar(this.b[this.i] ?? 0)} ${context}`)
  }
  ws(): void {
    const b = this.b
    while (this.i < b.length) {
      const c = b[this.i]
      if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return
      this.i++
    }
  }
  peek(): number {
    if (this.i >= this.b.length) this.eof()
    return this.b[this.i] ?? 0
  }

  value(depth: number): JValue {
    this.ws()
    const c = this.peek()
    switch (c) {
      case 0x7b:
        return this.object(depth + 1)
      case 0x5b:
        return this.array(depth + 1)
      case 0x22:
        return { t: "string", v: this.string() }
      case 0x74:
        this.literal("true")
        return { t: "bool", v: true }
      case 0x66:
        this.literal("false")
        return { t: "bool", v: false }
      case 0x6e:
        this.literal("null")
        return { t: "null" }
    }
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) return { t: "number", text: this.number() }
    return this.invalid("looking for beginning of value")
  }

  object(depth: number): JValue {
    if (depth > MAX_NESTING) this.fail("exceeded max depth")
    this.i++
    const entries: Array<readonly [string, JValue]> = []
    this.ws()
    if (this.peek() === 0x7d) {
      this.i++
      return { t: "object", entries }
    }
    for (;;) {
      this.ws()
      if (this.peek() !== 0x22) this.invalid("looking for beginning of object key string")
      const key = this.string()
      this.ws()
      if (this.peek() !== 0x3a) this.invalid("after object key")
      this.i++
      const v = this.value(depth)
      entries.push([key, v])
      this.ws()
      const c = this.peek()
      if (c === 0x2c) {
        this.i++
        continue
      }
      if (c === 0x7d) {
        this.i++
        return { t: "object", entries }
      }
      this.invalid("after object key:value pair")
    }
  }

  array(depth: number): JValue {
    if (depth > MAX_NESTING) this.fail("exceeded max depth")
    this.i++
    const items: Array<JValue> = []
    this.ws()
    if (this.peek() === 0x5d) {
      this.i++
      return { t: "array", items }
    }
    for (;;) {
      items.push(this.value(depth))
      this.ws()
      const c = this.peek()
      if (c === 0x2c) {
        this.i++
        continue
      }
      if (c === 0x5d) {
        this.i++
        return { t: "array", items }
      }
      this.invalid("after array element")
    }
  }

  literal(word: string): void {
    this.i++
    for (let k = 1; k < word.length; k++) {
      const c = this.peek()
      if (c !== word.charCodeAt(k)) this.invalid(`in literal ${word} (expecting ${quoteChar(word.charCodeAt(k))})`)
      this.i++
    }
  }

  digits(): void {
    while (this.i < this.b.length && (this.b[this.i] ?? 0) >= 0x30 && (this.b[this.i] ?? 0) <= 0x39) this.i++
  }

  digit(context = "in numeric literal"): void {
    const c = this.peek()
    if (c < 0x30 || c > 0x39) this.invalid(context)
  }

  number(): string {
    const start = this.i
    if (this.b[this.i] === 0x2d) {
      this.i++
      this.digit()
    }
    if (this.b[this.i] === 0x30) this.i++
    else this.digits()
    if (this.i < this.b.length && this.b[this.i] === 0x2e) {
      this.i++
      this.digit("after decimal point in numeric literal")
      this.digits()
    }
    if (this.i < this.b.length && (this.b[this.i] === 0x65 || this.b[this.i] === 0x45)) {
      this.i++
      const c = this.peek()
      if (c === 0x2b || c === 0x2d) this.i++
      this.digit("in exponent of numeric literal")
      this.digits()
    }
    return utf8.decode(this.b.subarray(start, this.i))
  }

  hex4(): number {
    let v = 0
    for (let k = 0; k < 4; k++) {
      const c = this.peek()
      const d =
        c >= 0x30 && c <= 0x39 ? c - 0x30 : c >= 0x61 && c <= 0x66 ? c - 0x57 : c >= 0x41 && c <= 0x46 ? c - 0x37 : -1
      if (d < 0) this.invalid("in \\u hexadecimal character escape")
      v = v * 16 + d
      this.i++
    }
    return v
  }

  string(): string {
    this.i++
    const b = this.b
    let out = ""
    let run = this.i
    for (;;) {
      if (this.i >= b.length) this.eof()
      const c = b[this.i] ?? 0
      if (c === 0x22) {
        out += utf8.decode(b.subarray(run, this.i))
        this.i++
        return out
      }
      if (c < 0x20) this.invalid("in string literal")
      if (c !== 0x5c) {
        this.i++
        continue
      }
      out += utf8.decode(b.subarray(run, this.i))
      this.i++
      const e = this.peek()
      this.i++
      switch (e) {
        case 0x22:
          out += '"'
          break
        case 0x5c:
          out += "\\"
          break
        case 0x2f:
          out += "/"
          break
        case 0x62:
          out += "\b"
          break
        case 0x66:
          out += "\f"
          break
        case 0x6e:
          out += "\n"
          break
        case 0x72:
          out += "\r"
          break
        case 0x74:
          out += "\t"
          break
        case 0x75: {
          const u = this.hex4()
          if (u >= 0xd800 && u < 0xdc00) {
            // A pair only when the next escape is its low half; otherwise U+FFFD.
            const save = this.i
            if (b[this.i] === 0x5c && b[this.i + 1] === 0x75) {
              this.i += 2
              const lo = this.hex4()
              if (lo >= 0xdc00 && lo < 0xe000) {
                out += String.fromCharCode(u, lo)
                break
              }
            }
            this.i = save
            out += "�"
          } else if (u >= 0xdc00 && u < 0xe000) out += "�"
          else out += String.fromCharCode(u)
          break
        }
        default:
          this.i--
          this.invalid("in string escape code")
      }
      run = this.i
    }
  }
}

const parseOrThrow = (input: string | Uint8Array): JValue => {
  const p = new Parser(typeof input === "string" ? encoder.encode(input) : input)
  const v = p.value(0)
  p.ws()
  if (p.i < p.b.length) p.invalid("after top-level value")
  return v
}

export const parse = (input: string | Uint8Array): JValue | JsonError => {
  try {
    return parseOrThrow(input)
  } catch (e) {
    if (e instanceof JsonError) return e
    throw e
  }
}

/**
 * Parses the first JSON value as json.Decoder.Decode reads it: whatever follows the value is never
 * read; nothing but whitespace is "EOF", and a value cut short is "unexpected EOF".
 */
export const parseFirst = (input: string | Uint8Array): JValue | JsonError => {
  const p = new Parser(typeof input === "string" ? encoder.encode(input) : input)
  p.ws()
  if (p.i >= p.b.length) return new JsonError("EOF")
  try {
    return p.value(0)
  } catch (e) {
    if (e instanceof JsonError)
      return e.message === "unexpected end of JSON input" ? new JsonError("unexpected EOF") : e
    throw e
  }
}

/** A JavaScript value (from a JSON import) as a tree. */
export const fromJs = (v: unknown): JValue => {
  if (v === null || v === undefined) return { t: "null" }
  if (typeof v === "string") return { t: "string", v }
  if (typeof v === "number") return { t: "number", text: String(v) }
  if (typeof v === "boolean") return { t: "bool", v }
  if (Array.isArray(v)) return { t: "array", items: v.map(fromJs) }
  if (typeof v === "object") return { t: "object", entries: Object.entries(v).map(([k, x]) => [k, fromJs(x)] as const) }
  return { t: "null" }
}

// ---- Unmarshal ----------------------------------------------------------------------------------

/** A list that marshals as null; an empty array marshals as []. */
export const NIL: ReadonlyArray<never> = Object.freeze([])

/** A nil slice of A. */
export const nil = <A>(): ReadonlyArray<A> => NIL

interface Ctx {
  err: JsonError | undefined
  /** A key no struct field takes is an error. */
  strict?: boolean
  struct: string | undefined
  fields: Array<string>
}

const kindOf = (v: JValue): string => (v.t === "bool" ? "bool" : v.t)

const typeError = (ctx: Ctx, value: string, typeName: string) => {
  if (ctx.err !== undefined) return
  ctx.err =
    ctx.struct !== undefined || ctx.fields.length > 0
      ? new JsonError(
          `json: cannot unmarshal ${value} into field ${ctx.struct ?? ""}.${ctx.fields.join(".")} of type ${typeName}`
        )
      : new JsonError(`json: cannot unmarshal ${value} into value of type ${typeName}`)
}

export interface Codec<A> {
  readonly typeName: string
  /** The struct's name, for error context. */
  readonly name: string
  readonly zero: () => A
  readonly decode: (v: JValue, cur: A, ctx: Ctx) => A
  readonly encode: (a: A) => JValue
  readonly empty: (a: A) => boolean
}

export const string: Codec<string> = {
  typeName: "string",
  name: "string",
  zero: () => "",
  decode: (v, cur, ctx) => {
    if (v.t === "string") return v.v
    if (v.t !== "null") typeError(ctx, kindOf(v), "string")
    return cur
  },
  encode: (v) => ({ t: "string", v }),
  empty: (a) => a === ""
}

export const bool: Codec<boolean> = {
  typeName: "bool",
  name: "bool",
  zero: () => false,
  decode: (v, cur, ctx) => {
    if (v.t === "bool") return v.v
    if (v.t !== "null") typeError(ctx, kindOf(v), "bool")
    return cur
  },
  encode: (v) => ({ t: "bool", v }),
  empty: (a) => !a
}

const INT_LITERAL = /^-?\d+$/
const MAX_INT64 = 2n ** 63n - 1n

export const int = (typeName: "int" | "int64"): Codec<number> => ({
  typeName,
  name: typeName,
  zero: () => 0,
  decode: (v, cur, ctx) => {
    if (v.t === "number") {
      if (INT_LITERAL.test(v.text)) {
        const n = BigInt(v.text)
        if (n <= MAX_INT64 && n >= -MAX_INT64 - 1n) return Number(n)
      }
      typeError(ctx, "number " + v.text, typeName)
      return cur
    }
    if (v.t !== "null") typeError(ctx, kindOf(v), typeName)
    return cur
  },
  encode: (n) => ({ t: "number", text: String(n) }),
  empty: (a) => a === 0
})

export const bigint64: Codec<bigint> = {
  typeName: "int64",
  name: "int64",
  zero: () => 0n,
  decode: (v, cur, ctx) => {
    if (v.t === "number") {
      if (INT_LITERAL.test(v.text)) {
        const n = BigInt(v.text)
        if (n <= MAX_INT64 && n >= -MAX_INT64 - 1n) return n
      }
      typeError(ctx, "number " + v.text, "int64")
      return cur
    }
    if (v.t !== "null") typeError(ctx, kindOf(v), "int64")
    return cur
  },
  encode: (n) => ({ t: "number", text: n.toString() }),
  empty: (a) => a === 0n
}

export const float64: Codec<number> = {
  typeName: "float64",
  name: "float64",
  zero: () => 0,
  decode: (v, cur, ctx) => {
    if (v.t === "number") {
      const n = Number(v.text)
      if (Number.isFinite(n)) return n
      typeError(ctx, "number " + v.text, "float64")
      return cur
    }
    if (v.t !== "null") typeError(ctx, kindOf(v), "float64")
    return cur
  },
  encode: (n) => ({ t: "number", text: Object.is(n, -0) ? "-0" : String(n) }),
  empty: (a) => a === 0
}

export const slice = <A>(elem: Codec<A>): Codec<ReadonlyArray<A>> => ({
  typeName: "[]" + elem.typeName,
  name: "",
  zero: () => NIL,
  decode: (v, cur, ctx) => {
    if (v.t === "null") return NIL
    if (v.t !== "array") {
      typeError(ctx, kindOf(v), "[]" + elem.typeName)
      return cur
    }
    return v.items.map((x, i) => elem.decode(x, i < cur.length ? (cur[i] as A) : elem.zero(), ctx))
  },
  encode: (a) => (a === NIL ? { t: "null" } : { t: "array", items: a.map(elem.encode) }),
  empty: (a) => a.length === 0
})

export const NIL_MAP: Readonly<Record<string, never>> = Object.freeze(Object.create(null) as Record<string, never>)

export const stringMap = <A>(elem: Codec<A>): Codec<Readonly<Record<string, A>>> => ({
  typeName: "map[string]" + elem.typeName,
  name: "",
  zero: () => NIL_MAP,
  decode: (v, cur, ctx) => {
    if (v.t === "null") return NIL_MAP
    if (v.t !== "object") {
      typeError(ctx, kindOf(v), "map[string]" + elem.typeName)
      return cur
    }
    const out = Object.assign(Object.create(null) as Record<string, A>, cur)
    for (const [k, x] of v.entries) out[k] = elem.decode(x, elem.zero(), ctx)
    return out
  },
  encode: (m) =>
    m === NIL_MAP
      ? { t: "null" }
      : {
          t: "object",
          entries: Object.keys(m)
            .sort(compareBytes)
            .map((k) => [k, elem.encode(m[k] as A)] as const)
        },
  empty: (m) => Object.keys(m).length === 0
})

export const ptr = <A>(elem: Codec<A>): Codec<A | undefined> => ({
  typeName: "*" + elem.typeName,
  name: "",
  zero: () => undefined,
  decode: (v, cur, ctx) => (v.t === "null" ? undefined : elem.decode(v, cur ?? elem.zero(), ctx)),
  encode: (a) => (a === undefined ? { t: "null" } : elem.encode(a)),
  empty: (a) => a === undefined
})

/** One field of a struct: its codec and whether it is omitempty. */
export interface Field<A> {
  readonly codec: Codec<A>
  readonly omitempty: boolean
}

export const field = <A>(codec: Codec<A>, omitempty = false): Field<A> => ({ codec, omitempty })

type Fields<A> = { readonly [K in keyof A]: Field<A[K]> }

export const struct = <A extends object>(name: string, typeName: string, fields: Fields<A>): Codec<A> => {
  const keys = Object.keys(fields) as Array<keyof A & string> // the declared fields, in order
  const fieldOf = (k: keyof A & string): Field<A[keyof A & string]> => fields[k]
  const zero = (): A => {
    const out: Partial<A> = {}
    for (const k of keys) out[k] = fieldOf(k).codec.zero()
    return out as A // every key set above
  }
  return {
    typeName,
    name,
    zero,
    decode: (v, cur, ctx) => {
      if (v.t === "null") return cur
      if (v.t !== "object") {
        typeError(ctx, kindOf(v), typeName)
        return cur
      }
      const out: A = { ...cur }
      for (const [key, x] of v.entries) {
        let k = keys.find((f) => f === key)
        if (k === undefined) {
          const folded = key.toLowerCase()
          k = keys.find((f) => f.toLowerCase() === folded)
        }
        if (k === undefined) {
          if (ctx.strict === true && ctx.err === undefined)
            ctx.err = new JsonError(`json: unknown field ${quoted(key)}`)
          continue
        }
        const savedStruct = ctx.struct
        const depth = ctx.fields.length
        ctx.struct = name
        ctx.fields.push(k)
        out[k] = fieldOf(k).codec.decode(x, out[k], ctx)
        ctx.fields.length = depth
        ctx.struct = savedStruct
      }
      return out
    },
    encode: (a) => ({
      t: "object",
      entries: keys.flatMap((k) => {
        const f = fieldOf(k)
        if (f.omitempty && f.codec.empty(a[k])) return []
        return [[k, f.codec.encode(a[k])] as const]
      })
    }),
    empty: () => false
  }
}

export const anyValue: Codec<JValue> = {
  typeName: "interface {}",
  name: "",
  zero: () => ({ t: "null" }),
  decode: (v) => v,
  encode: (v) => v,
  empty: (v) => v.t === "null"
}

/** The value (as far as it decoded) and the first error. */
export const unmarshalTree = <A>(
  v: JValue,
  codec: Codec<A>,
  options: { readonly disallowUnknownFields?: boolean } = {}
): { readonly value: A; readonly err?: JsonError } => {
  const ctx: Ctx = { err: undefined, struct: undefined, fields: [], strict: options.disallowUnknownFields === true }
  const value = codec.decode(v, codec.zero(), ctx)
  return ctx.err === undefined ? { value } : { value, err: ctx.err }
}

/** A syntax error first, else the value and the first type error. */
export const unmarshal = <A>(
  input: string | Uint8Array,
  codec: Codec<A>
): { readonly value: A; readonly err?: JsonError } => {
  const tree = parse(input)
  if (tree instanceof JsonError) return { value: codec.zero(), err: tree }
  return unmarshalTree(tree, codec)
}

/**
 * json.NewDecoder(r).Decode into a value of this codec, optionally with DisallowUnknownFields: the
 * first JSON value only ({@link parseFirst}), then the value and the first error.
 */
export const decode = <A>(
  input: string | Uint8Array,
  codec: Codec<A>,
  options: { readonly disallowUnknownFields?: boolean } = {}
): { readonly value: A; readonly err?: JsonError } => {
  const tree = parseFirst(input)
  if (tree instanceof JsonError) return { value: codec.zero(), err: tree }
  return unmarshalTree(tree, codec, options)
}

// ---- Marshal ------------------------------------------------------------------------------------

const LS = String.fromCharCode(0x2028)
const PS = String.fromCharCode(0x2029)
const HTML_ESCAPES: Readonly<Record<string, string>> = {
  "<": "\\u003c",
  ">": "\\u003e",
  "&": "\\u0026",
  [LS]: "\\u2028",
  [PS]: "\\u2029"
}
const HTML = new RegExp(`[<>&${LS}${PS}]`, "g")

export const quote = (s: string): string =>
  JSON.stringify(wellFormedString(s)).replace(HTML, (c) => HTML_ESCAPES[c] ?? c)

/** A tree as text, indented when indent is given. */
export const stringify = (v: JValue, indent = ""): string => {
  const nl = (depth: number) => (indent === "" ? "" : "\n" + indent.repeat(depth))
  const colon = indent === "" ? ":" : ": "
  const write = (x: JValue, depth: number): string => {
    switch (x.t) {
      case "null":
        return "null"
      case "bool":
        return x.v ? "true" : "false"
      case "number":
        return x.text
      case "string":
        return quote(x.v)
      case "array":
        if (x.items.length === 0) return "[]"
        return "[" + x.items.map((i) => nl(depth + 1) + write(i, depth + 1)).join(",") + nl(depth) + "]"
      case "object":
        if (x.entries.length === 0) return "{}"
        return (
          "{" +
          x.entries.map(([k, i]) => nl(depth + 1) + quote(k) + colon + write(i, depth + 1)).join(",") +
          nl(depth) +
          "}"
        )
    }
  }
  return write(v, 0)
}

export const marshal = <A>(a: A, codec: Codec<A>): string => stringify(codec.encode(a))

/** json.MarshalIndent(v, "", indent) of a value of this codec. */
export const marshalIndent = <A>(a: A, codec: Codec<A>, indent = "  "): string => stringify(codec.encode(a), indent)
