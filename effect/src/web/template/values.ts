// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Values as Go's templates see them: html/template's typed content (template.HTML, template.JS, …),
 * truth, fmt's %v, and a Go-style Sprintf for the verbs the pages use.
 */

export type ContentKind = "css" | "html" | "htmlAttr" | "js" | "jsStr" | "url" | "srcset"

/** Content a handler vouches for, as Go's `template.HTML(...)` and its siblings. */
export class Content {
  constructor(
    readonly kind: ContentKind,
    readonly value: string
  ) {}
  toString(): string {
    return this.value
  }
}

export const HTML = (s: string) => new Content("html", s)
export const JS = (s: string) => new Content("js", s)
export const URL = (s: string) => new Content("url", s)
export const HTMLAttr = (s: string) => new Content("htmlAttr", s)
export const CSS = (s: string) => new Content("css", s)
export const JSStr = (s: string) => new Content("jsStr", s)
export const Srcset = (s: string) => new Content("srcset", s)

/**
 * A float64 that must print as one (Go prints `float64(3)` as "3", but `1e6` as "1e+06"). Plain
 * numbers print as integers when they are whole.
 */
export class Float {
  constructor(readonly value: number) {}
}

/** A value with Go's String method (fmt.Stringer). */
export interface Stringer {
  readonly String: () => string
}

const isStringer = (v: unknown): v is Stringer =>
  typeof v === "object" && v !== null && typeof (v as { String?: unknown }).String === "function"

/** Go's template truth: zero values, empty collections and nil are false; a struct is true. */
export const truth = (v: unknown): boolean => {
  if (v === undefined || v === null) return false
  if (typeof v === "boolean") return v
  if (typeof v === "number") return v !== 0
  if (typeof v === "bigint") return v !== 0n
  if (typeof v === "string") return v.length > 0
  if (v instanceof Content) return v.value.length > 0
  if (v instanceof Float) return v.value !== 0
  if (Array.isArray(v)) return v.length > 0
  if (v instanceof Map || v instanceof Set) return v.size > 0
  if (v instanceof Uint8Array) return v.length > 0
  return true
}

/** strconv.FormatFloat(f, 'g', -1, 64), as fmt's %v prints a float64. */
export const formatFloatG = (f: number): string => {
  if (Number.isNaN(f)) return "NaN"
  if (f === Infinity) return "+Inf"
  if (f === -Infinity) return "-Inf"
  if (f === 0) return Object.is(f, -0) ? "-0" : "0"
  const [mant, expText] = f.toExponential().split("e") as [string, string]
  const exp = Number(expText)
  if (exp < -4 || exp >= 21) {
    const e = Math.abs(exp)
    return `${mant}e${exp < 0 ? "-" : "+"}${e < 10 ? "0" + e : e}`
  }
  // Shortest digits, eprec 6: Go switches to %e at an exponent of 6 or more.
  if (exp >= 6) {
    const e = Math.abs(exp)
    return `${mant}e+${e < 10 ? "0" + e : e}`
  }
  return String(f)
}

const formatNumber = (n: number): string => (Number.isInteger(n) ? n.toFixed(0) : formatFloatG(n))

/** fmt's %v for one operand. */
export const formatV = (v: unknown): string => {
  if (v === undefined || v === null) return "<nil>"
  if (typeof v === "string") return v
  if (typeof v === "number") return Object.is(v, -0) ? "0" : formatNumber(v)
  if (typeof v === "bigint") return v.toString()
  if (typeof v === "boolean") return v ? "true" : "false"
  if (v instanceof Content) return v.value
  if (v instanceof Float) return formatFloatG(v.value)
  if (v instanceof Error) return v.message
  if (isStringer(v)) return v.String()
  if (Array.isArray(v)) return "[" + v.map(formatV).join(" ") + "]"
  if (v instanceof Map) {
    const keys = [...v.keys()].sort()
    return "map[" + keys.map((k) => `${formatV(k)}:${formatV(v.get(k))}`).join(" ") + "]"
  }
  if (typeof v === "object") {
    const o = v as Record<string, unknown>
    return (
      "{" +
      Object.keys(o)
        .map((k) => formatV(o[k]))
        .join(" ") +
      "}"
    )
  }
  return String(v)
}

const isStringOperand = (v: unknown) => typeof v === "string" || v instanceof Content

/** fmt.Sprint: a space between operands when neither side is a string. */
export const sprint = (args: ReadonlyArray<unknown>): string => {
  let out = ""
  args.forEach((a, i) => {
    if (i > 0 && !isStringOperand(a) && !isStringOperand(args[i - 1])) out += " "
    out += formatV(a)
  })
  return out
}

/** fmt.Sprintln: always spaces, and a newline. */
export const sprintln = (args: ReadonlyArray<unknown>): string => args.map(formatV).join(" ") + "\n"

const goQuote = (s: string): string => {
  let out = '"'
  for (const ch of s) {
    const c = ch.codePointAt(0) as number
    if (ch === '"') out += '\\"'
    else if (ch === "\\") out += "\\\\"
    else if (ch === "\n") out += "\\n"
    else if (ch === "\t") out += "\\t"
    else if (ch === "\r") out += "\\r"
    else if (c < 0x20 || c === 0x7f) out += "\\x" + c.toString(16).padStart(2, "0")
    else out += ch
  }
  return out + '"'
}

const numberOf = (v: unknown): number | undefined =>
  typeof v === "number" ? v : v instanceof Float ? v.value : typeof v === "bigint" ? Number(v) : undefined

/** fmt.Sprintf for the verbs templates use: %s %v %d %f %e %g %q %x %X %t %c %%, flags, width and precision. */
export const sprintf = (format: string, args: ReadonlyArray<unknown>): string => {
  let out = ""
  let argi = 0
  for (let i = 0; i < format.length; i++) {
    const c = format[i] as string
    if (c !== "%") {
      out += c
      continue
    }
    const m = /^([-+# 0]*)(\d+|\*)?(?:\.(\d*|\*))?([a-zA-Z%])/.exec(format.slice(i + 1))
    if (m === null) {
      out += "%!(NOVERB)"
      continue
    }
    i += m[0].length
    const flags = m[1] ?? ""
    const widthText = m[2]
    const width = widthText === "*" ? Number(args[argi++]) : widthText === undefined ? undefined : Number(widthText)
    const precText = m[3]
    const prec = precText === "*" ? Number(args[argi++]) : precText === undefined ? undefined : Number(precText || "0")
    const verb = m[4] as string
    if (verb === "%") {
      out += "%"
      continue
    }
    if (argi >= args.length) {
      out += `%!${verb}(MISSING)`
      continue
    }
    const arg = args[argi++]
    let s: string
    const n = numberOf(arg)
    switch (verb) {
      case "v":
      case "s":
        s = formatV(arg)
        if (prec !== undefined) s = [...s].slice(0, prec).join("")
        break
      case "q":
        s = goQuote(formatV(arg))
        break
      case "d":
        if (n === undefined) {
          s = `%!d(${typeof arg}=${formatV(arg)})`
          break
        }
        s = Math.trunc(n).toFixed(0)
        if (flags.includes("+") && n >= 0) s = "+" + s
        break
      case "f":
      case "F":
      case "e":
      case "g":
        if (n === undefined) {
          s = `%!${verb}(${typeof arg}=${formatV(arg)})`
          break
        }
        if (verb === "e") s = n.toExponential(prec ?? 6).replace(/e([+-])(\d)$/, "e$10$2")
        else if (verb === "g") s = prec === undefined ? formatFloatG(n) : String(Number(n.toPrecision(prec)))
        else s = toFixed(n, prec ?? 6)
        if (flags.includes("+") && n >= 0) s = "+" + s
        break
      case "x":
      case "X":
        if (n !== undefined) s = Math.trunc(n).toString(16)
        else s = [...new TextEncoder().encode(formatV(arg))].map((b) => b.toString(16).padStart(2, "0")).join("")
        if (verb === "X") s = s.toUpperCase()
        break
      case "t":
        s = typeof arg === "boolean" ? String(arg) : `%!t(${formatV(arg)})`
        break
      case "c":
        s = n === undefined ? `%!c(${formatV(arg)})` : String.fromCodePoint(n)
        break
      default:
        s = `%!${verb}(${formatV(arg)})`
    }
    if (width !== undefined && [...s].length < width) {
      const pad = width - [...s].length
      if (flags.includes("-")) s = s + " ".repeat(pad)
      else if (flags.includes("0") && "dfFeg".includes(verb)) {
        const sign = s.startsWith("-") || s.startsWith("+") ? (s[0] as string) : ""
        s = sign + "0".repeat(pad) + s.slice(sign.length)
      } else s = " ".repeat(pad) + s
    }
    out += s
  }
  if (argi < args.length)
    out +=
      "%!(EXTRA " +
      args
        .slice(argi)
        .map((a) => `${typeof a}=${formatV(a)}`)
        .join(", ") +
      ")"
  return out
}

/** The exact decimal digits of a finite, non-negative double, and where its point goes. */
const exactDecimal = (x: number): { digits: string; point: number } => {
  const view = new DataView(new ArrayBuffer(8))
  view.setFloat64(0, x)
  const bits = view.getBigUint64(0)
  const expBits = Number((bits >> 52n) & 0x7ffn)
  let mant = bits & ((1n << 52n) - 1n)
  let e: number
  if (expBits === 0) e = -1074
  else {
    mant |= 1n << 52n
    e = expBits - 1075
  }
  if (e >= 0) {
    const digits = (mant << BigInt(e)).toString()
    return { digits, point: digits.length }
  }
  const digits = (mant * 5n ** BigInt(-e)).toString().padStart(-e + 1, "0")
  return { digits, point: digits.length + e }
}

/** strconv's %.Nf: the exact value rounded half to even (JS's toFixed rounds a tie up). */
export const toFixed = (x: number, prec: number): string => {
  if (!Number.isFinite(x)) return formatFloatG(x)
  const neg = x < 0 || Object.is(x, -0)
  const { digits, point } = exactDecimal(Math.abs(x))
  const keep = point + prec
  let kept = digits.slice(0, Math.max(keep, 0))
  const rest = keep >= 0 ? digits.slice(keep) : "0".repeat(-keep) + digits
  const first = rest[0] ?? "0"
  const tail = rest.slice(1)
  const lastKept = Number(kept[kept.length - 1] ?? "0")
  const up = first > "5" || (first === "5" && (/[1-9]/.test(tail) || lastKept % 2 === 1))
  if (kept === "") kept = "0"
  let n = BigInt(kept)
  if (up) n += 1n
  let s = n.toString().padStart(prec + 1, "0")
  s = prec > 0 ? s.slice(0, s.length - prec) + "." + s.slice(s.length - prec) : s
  return (neg ? "-" : "") + s
}
