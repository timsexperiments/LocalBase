// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What the inference routes share for forms and JSON text: a multipart body as Go's
 * mime/multipart.Writer writes one, JavaScript's Number() and trim for form fields, and JSON as
 * Go's encoder writes it with HTML escaping off.
 */
import { randomBytes } from "node:crypto"
import { wellFormed } from "../../structuredoutput/gojson.ts"

const encoder = new TextEncoder()

/** Go's multipart.Writer: parts in order, a random boundary. */
export class MultipartWriter {
  readonly boundary = randomBytes(30).toString("hex")
  private readonly chunks: Array<Uint8Array> = []
  private first = true

  private start(headers: ReadonlyArray<readonly [string, string]>): void {
    const lead = this.first ? `--${this.boundary}\r\n` : `\r\n--${this.boundary}\r\n`
    this.first = false
    this.chunks.push(encoder.encode(lead + headers.map(([k, v]) => `${k}: ${v}\r\n`).join("") + "\r\n"))
  }

  /** WriteField: a form-data part named name holding value. */
  writeField(name: string, value: string): void {
    this.start([["Content-Disposition", `form-data; name="${escapeQuotes(name)}"`]])
    this.chunks.push(encoder.encode(value))
  }

  /** CreateFormFile: a file part with its name, typed application/octet-stream. */
  writeFile(field: string, filename: string, data: Uint8Array): void {
    this.writePart(
      [
        ["Content-Disposition", `form-data; name="${escapeQuotes(field)}"; filename="${escapeQuotes(filename)}"`],
        ["Content-Type", "application/octet-stream"]
      ],
      data
    )
  }

  /** CreatePart with the given headers (in Go's sorted order) and body. */
  writePart(headers: ReadonlyArray<readonly [string, string]>, data: Uint8Array): void {
    this.start(headers)
    this.chunks.push(data)
  }

  /** Close: the closing boundary, and the body. */
  close(): Uint8Array {
    this.chunks.push(encoder.encode(`${this.first ? "" : "\r\n"}--${this.boundary}--\r\n`))
    return Buffer.concat(this.chunks)
  }

  /** FormDataContentType. */
  contentType(): string {
    return `multipart/form-data; boundary=${this.boundary}`
  }
}

/** mime/multipart's escapeQuotes. */
const escapeQuotes = (s: string): string => s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')

/** fmt's %q of a string, for ASCII printable text (Go escapes the rest). */
export const goQuote = (s: string): string => {
  let out = '"'
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0
    if (ch === '"' || ch === "\\") out += "\\" + ch
    else if (c === 0x07) out += "\\a"
    else if (c === 0x08) out += "\\b"
    else if (c === 0x0c) out += "\\f"
    else if (c === 0x0a) out += "\\n"
    else if (c === 0x0d) out += "\\r"
    else if (c === 0x09) out += "\\t"
    else if (c === 0x0b) out += "\\v"
    else if (c < 0x20 || c === 0x7f) out += "\\x" + c.toString(16).padStart(2, "0")
    else out += ch
  }
  return out + '"'
}

/** JavaScript's Number(string) for form fields: trimmed decimal (or hex/binary/octal) text, "" as 0, else NaN. */
export const jsNumber = (s: string): number => {
  const t = s.trim()
  if (t === "") return 0
  if (t.length > 2 && t[0] === "0" && "xXbBoO".includes(t[1] ?? "")) {
    const digits = t.slice(2)
    const valid = { x: /^[0-9a-fA-F]+$/, b: /^[01]+$/, o: /^[0-7]+$/ }[(t[1] ?? "").toLowerCase() as "x" | "b" | "o"]
    if (!valid.test(digits)) return NaN
    const n = BigInt(t.slice(0, 2).toLowerCase() + digits)
    // strconv.ParseUint: beyond 64 bits is an error.
    return n > 18446744073709551615n ? NaN : Number(n)
  }
  if (t === "Infinity" || t === "+Infinity") return Infinity
  if (t === "-Infinity") return -Infinity
  if (!/^[0-9+\-.eE]+$/.test(t)) return NaN
  return Number(t)
}

const LS = String.fromCharCode(0x2028)
const PS = String.fromCharCode(0x2029)

const sortDeep = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(sortDeep)
  if (typeof v === "object" && v !== null) {
    const o = v as Record<string, unknown> // a JSON object
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(o).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
      Object.defineProperty(out, k, { value: sortDeep(o[k]), enumerable: true, writable: true, configurable: true })
    }
    return out
  }
  return v
}

/**
 * marshalNoEscape: json.Encoder with SetEscapeHTML(false), as JSON.stringify writes it, but with
 * U+2028 and U+2029 escaped and lone surrogates as U+FFFD, as Go writes them. An object keeps its
 * key order (Go's orderedJSON); sorted is a map's.
 */
export const marshalNoEscape = (v: unknown, sorted = false): string =>
  (JSON.stringify(wellFormed(sorted ? sortDeep(v) : v)) ?? "null").replaceAll(LS, "\\u2028").replaceAll(PS, "\\u2029")
