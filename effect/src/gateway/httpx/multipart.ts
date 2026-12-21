// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Bounded multipart forms (internal/gateway/httpx/multipart.go, form.go), read as Go's
 * mime/multipart reads them: the same boundary lines (`\r\n` or, from the first boundary on, `\n`),
 * the same part headers (textproto's rules), the same end of a part's body, quoted-printable parts
 * decoded as NextPart decodes them, and the same errors for a form that is cut short or malformed.
 */
import { utf8Text } from "./gojson.ts"
import { fileTypeOf, parseMediaType } from "./mediatype.ts"

/**
 * How many parts a form may have. Every part costs memory however little is in it, so the body limit
 * alone lets a form cost gigabytes. These routes take a few fields each, and this is the limit the
 * standard library sets for its own form reader.
 */
export const MAX_FORM_PARTS = 1000

/** One part of a form: a value, or a file with its name and type. */
export interface FormPart {
  readonly value: string
  readonly file: Uint8Array
  readonly filename: string
  /** From the filename extension, as Bun's File.type; the part header is ignored. */
  readonly ctype: string
  readonly isFile: boolean
}

export type Form = Map<string, Array<FormPart>>

/** A form that could not be read, with Go's reason. */
export class MultipartError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "MultipartError"
  }
}

const PEEK_BUFFER_SIZE = 4096
const MAX_MIME_HEADER_SIZE = 10 << 20
const MAX_MIME_HEADERS = 10000

const encode = (s: string) => new TextEncoder().encode(s)

const startsWith = (b: Uint8Array, prefix: Uint8Array, at = 0): boolean => {
  if (b.length - at < prefix.length) return false
  for (let i = 0; i < prefix.length; i++) if (b[at + i] !== prefix[i]) return false
  return true
}

const equal = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && startsWith(a, b)

const skipLWSP = (b: Uint8Array): Uint8Array => {
  let i = 0
  while (i < b.length && (b[i] === 0x20 || b[i] === 0x09)) i++
  return b.subarray(i)
}

const TOKEN_BYTE = /[!#$%&'*+\-.^_`|~0-9A-Za-z]/

/** textproto's canonical key, or undefined for a key it refuses. */
const canonicalKey = (k: string): string | undefined => {
  if (k === "") return undefined
  let noCanon = false
  for (const c of k) {
    if (TOKEN_BYTE.test(c)) continue
    if (c === " ") {
      noCanon = true
      continue
    }
    return undefined
  }
  if (noCanon) return k
  let upper = true
  let out = ""
  for (const c of k) {
    out += upper ? c.toUpperCase() : c.toLowerCase()
    upper = c === "-"
  }
  return out
}

const validValueByte = (c: number): boolean => c === 0x09 || (c >= 0x20 && c !== 0x7f)

const first = (h: Map<string, Array<string>>, key: string): string => h.get(key)?.[0] ?? ""

/** strings.EqualFold against an ASCII word: only ASCII letters fold. */
const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase())

const fromHex = (b: number | undefined): number | undefined => {
  if (b === undefined) return undefined
  if (b >= 0x30 && b <= 0x39) return b - 0x30
  if (b >= 0x41 && b <= 0x46) return b - 0x41 + 10
  if (b >= 0x61 && b <= 0x66) return b - 0x61 + 10 // badly encoded, accepted
  return undefined
}

const isQPDiscardWhitespace = (c: number | undefined) => c === 0x0a || c === 0x0d || c === 0x20 || c === 0x09

/**
 * mime/quotedprintable's Reader, read to the end (io.ReadAll): its lines as bufio.ReadSlice gives them
 * with the default 4096-byte buffer, "=\r\n" and "=\n" soft breaks, a "=" at the very end ignored, a "="
 * not followed by two hex digits taken literally unless it ends the line, bytes from 0x80 passed
 * through, and the same refusals.
 */
export const decodeQuotedPrintable = (src: Uint8Array): Uint8Array => {
  const out = new Uint8Array(src.length)
  let n = 0
  let pos = 0
  while (pos < src.length) {
    // ReadSlice('\n'): a line, the rest of the input (EOF), or a full buffer (an error, after the line).
    const rest = src.subarray(pos)
    const nl = rest.subarray(0, PEEK_BUFFER_SIZE).indexOf(0x0a)
    let whole: Uint8Array
    let rerr: "eof" | "full" | "bad" | undefined
    if (nl >= 0) {
      whole = rest.subarray(0, nl + 1)
      rerr = undefined
    } else if (rest.length > PEEK_BUFFER_SIZE) {
      whole = rest.subarray(0, PEEK_BUFFER_SIZE)
      rerr = "full"
    } else {
      whole = rest
      rerr = "eof"
    }
    pos += whole.length
    const hasLF = whole[whole.length - 1] === 0x0a
    const hasCR = hasLF && whole[whole.length - 2] === 0x0d
    let end = whole.length
    while (end > 0 && isQPDiscardWhitespace(whole[end - 1])) end--
    let line: Uint8Array = whole.subarray(0, end)
    if (line[line.length - 1] === 0x3d) {
      let r = end
      while (r < whole.length && (whole[r] === 0x20 || whole[r] === 0x09)) r++
      const right = whole.subarray(r)
      line = line.subarray(0, line.length - 1)
      const softBreak = right[0] === 0x0a || (right[0] === 0x0d && right[1] === 0x0a)
      if (!softBreak && !(right.length === 0 && line.length > 0 && rerr === "eof")) rerr = "bad"
    } else if (hasLF) {
      line = Uint8Array.from([...line, ...(hasCR ? [0x0d, 0x0a] : [0x0a])])
    }
    for (let i = 0; i < line.length; i++) {
      let b = line[i] ?? 0
      if (b === 0x3d) {
        const hi = fromHex(line[i + 1])
        const lo = fromHex(line[i + 2])
        if (hi === undefined || lo === undefined) {
          const next = line[i + 1]
          if (next === undefined || next === 0x0d || next === 0x0a) {
            throw new MultipartError("quotedprintable: invalid escape")
          }
          // Taken as a literal "=".
        } else {
          b = (hi << 4) | lo
          i += 2
        }
      } else if (b !== 0x09 && b !== 0x0d && b !== 0x0a && b < 0x80 && (b < 0x20 || b > 0x7e)) {
        throw new MultipartError("quotedprintable: invalid unescaped byte in body")
      }
      out[n++] = b
    }
    if (rerr === "bad") throw new MultipartError("quotedprintable: invalid bytes after =")
    if (rerr === "full") throw new MultipartError("bufio: buffer full")
    if (rerr === "eof") break
  }
  return out.slice(0, n)
}

/** mime/multipart's Reader over a whole body: NextPart one part at a time (the runs read a form's model with it). */
export class Reader {
  pos = 0
  partsRead = 0
  nl: Uint8Array
  nlDashBoundary: Uint8Array
  readonly dashBoundary: Uint8Array
  readonly dashBoundaryDash: Uint8Array

  constructor(
    readonly data: Uint8Array,
    boundary: string
  ) {
    const b = encode(boundary)
    this.nl = encode("\r\n")
    this.nlDashBoundary = Uint8Array.from([0x0d, 0x0a, 0x2d, 0x2d, ...b])
    this.dashBoundary = Uint8Array.from([0x2d, 0x2d, ...b])
    this.dashBoundaryDash = Uint8Array.from([0x2d, 0x2d, ...b, 0x2d, 0x2d])
  }

  /** bufio.ReadSlice('\n') with Go's 4096-byte buffer: the line, and whether input ended first. */
  readSlice(): { readonly line: Uint8Array; readonly eof: boolean } {
    const rest = this.data.subarray(this.pos)
    const nl = rest.subarray(0, PEEK_BUFFER_SIZE).indexOf(0x0a)
    if (nl >= 0) {
      this.pos += nl + 1
      return { line: rest.subarray(0, nl + 1), eof: false }
    }
    if (rest.length >= PEEK_BUFFER_SIZE) throw new MultipartError("multipart: NextPart: bufio: buffer full")
    this.pos = this.data.length
    return { line: rest, eof: true }
  }

  /** bufio.ReadLine, joined: a line without its newline, or undefined at the end of input. */
  readLine(): Uint8Array | undefined {
    if (this.pos >= this.data.length) return undefined
    const rest = this.data.subarray(this.pos)
    const nl = rest.indexOf(0x0a)
    if (nl < 0) {
      this.pos = this.data.length
      return rest
    }
    this.pos += nl + 1
    return rest.subarray(0, nl > 0 && rest[nl - 1] === 0x0d ? nl - 1 : nl)
  }

  isFinalBoundary(line: Uint8Array): boolean {
    if (!startsWith(line, this.dashBoundaryDash)) return false
    const rest = skipLWSP(line.subarray(this.dashBoundaryDash.length))
    return rest.length === 0 || equal(rest, this.nl)
  }

  isBoundaryDelimiterLine(line: Uint8Array): boolean {
    if (!startsWith(line, this.dashBoundary)) return false
    const rest = skipLWSP(line.subarray(this.dashBoundary.length))
    // On the first part, lines ending in \n alone switch the reader to that mode.
    if (this.partsRead === 0 && rest.length === 1 && rest[0] === 0x0a) {
      this.nl = this.nl.subarray(1)
      this.nlDashBoundary = this.nlDashBoundary.subarray(1)
    }
    return equal(rest, this.nl)
  }

  /** textproto.ReadMIMEHeader. undefined: the input ended first (a plain io.EOF, which ends the form). */
  readHeader(): Map<string, Array<string>> | undefined {
    const m = new Map<string, Array<string>>()
    let memory = MAX_MIME_HEADER_SIZE - 400
    let headers = MAX_MIME_HEADERS
    const first = this.data[this.pos]
    if (first === 0x20 || first === 0x09) throw new MultipartError("malformed MIME header initial line")
    for (;;) {
      const line = this.readLine()
      if (line === undefined) return undefined
      if (line.length === 0) return m
      const trimmed = (b: Uint8Array) => {
        let i = 0
        let n = b.length
        while (i < n && (b[i] === 0x20 || b[i] === 0x09)) i++
        while (n > i && (b[n - 1] === 0x20 || b[n - 1] === 0x09)) n--
        return b.subarray(i, n)
      }
      const colonAt = line.indexOf(0x3a)
      if (colonAt < 0) throw new MultipartError("malformed MIME header: missing colon")
      const parts: Array<Uint8Array> = [trimmed(line)]
      // Continuation lines: the next line starts with a space or tab.
      for (;;) {
        const next = this.data[this.pos]
        if (next !== 0x20 && next !== 0x09) break
        while (this.data[this.pos] === 0x20 || this.data[this.pos] === 0x09) this.pos++
        const more = this.readLine()
        parts.push(encode(" "))
        if (more === undefined) break
        parts.push(trimmed(more))
      }
      const kv = Buffer.concat(parts)
      const colon = kv.indexOf(0x3a)
      const key = canonicalKey(utf8Text(kv.subarray(0, colon)))
      if (key === undefined) throw new MultipartError("malformed MIME header line")
      const v = kv.subarray(colon + 1)
      if (!v.every(validValueByte)) throw new MultipartError("malformed MIME header line")
      if (--headers < 0) throw new MultipartError("message too large")
      let i = 0
      while (i < v.length && (v[i] === 0x20 || v[i] === 0x09)) i++
      const value = v.subarray(i)
      const list = m.get(key)
      if (list === undefined) memory -= key.length + 200
      memory -= value.length
      if (memory < 0) throw new MultipartError("message too large")
      const text = utf8Text(value)
      if (list === undefined) m.set(key, [text])
      else list.push(text)
    }
  }

  /** How a boundary candidate ends: +1 a boundary, -1 data. Input is whole, so "need more" never arises. */
  private matchAfterPrefix(at: number, prefix: Uint8Array): number {
    const end = at + prefix.length
    if (end === this.data.length) return 1
    const c = this.data[end]
    if (c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a) return 1
    if (c === 0x2d) {
      if (end + 1 === this.data.length) return -1
      if (this.data[end + 1] === 0x2d) return 1
    }
    return -1
  }

  /** A part's body, from here to its boundary. */
  readBody(): Uint8Array {
    const start = this.pos
    let from = start
    // At the very start of a body, the boundary may come without a newline before it.
    if (startsWith(this.data, this.dashBoundary, start)) {
      if (this.matchAfterPrefix(start, this.dashBoundary) === 1) return this.data.subarray(start, start)
      from = start + this.dashBoundary.length
    }
    for (;;) {
      const i = Buffer.from(this.data.buffer, this.data.byteOffset, this.data.length).indexOf(this.nlDashBoundary, from)
      if (i < 0) throw new MultipartError("unexpected EOF")
      if (this.matchAfterPrefix(i, this.nlDashBoundary) === 1) {
        this.pos = i
        return this.data.subarray(start, i)
      }
      from = i + this.nlDashBoundary.length
    }
  }

  /**
   * NextPart: the next part's headers and body, or undefined after the last. Input that ends inside a
   * part's headers ends the form too: textproto returns a plain io.EOF there, which NextPart passes on.
   */
  nextPart(): { readonly header: Map<string, Array<string>>; readonly body: Uint8Array } | undefined {
    let expectNewPart = false
    for (;;) {
      const { line, eof } = this.readSlice()
      if (eof && this.isFinalBoundary(line)) return undefined
      if (eof) throw new MultipartError("multipart: NextPart: EOF")
      if (this.isBoundaryDelimiterLine(line)) {
        this.partsRead++
        const header = this.readHeader()
        if (header === undefined) return undefined
        const body = this.readBody()
        // NextPart, unlike NextRawPart, decodes a quoted-printable part.
        const cte = first(header, "Content-Transfer-Encoding")
        return { header, body: asciiLower(cte) === "quoted-printable" ? decodeQuotedPrintable(body) : body }
      }
      if (this.isFinalBoundary(line)) return undefined
      if (expectNewPart) throw new MultipartError("multipart: expecting a new Part")
      if (this.partsRead === 0) continue // the preamble
      if (equal(line, this.nl)) {
        expectNewPart = true
        continue
      }
      throw new MultipartError("multipart: unexpected line in Next()")
    }
  }
}

const parse = (contentType: string, body: Uint8Array): Form => {
  const mt = parseMediaType(contentType)
  const boundary = mt.params?.get("boundary") ?? ""
  if (mt.error !== undefined || mt.mediatype !== "multipart/form-data" || boundary === "") {
    throw new MultipartError("not multipart")
  }
  const r = new Reader(body, boundary)
  const out: Form = new Map()
  for (let parts = 0; ; parts++) {
    const p = r.nextPart()
    if (p === undefined) return out
    if (parts === MAX_FORM_PARTS) throw new MultipartError("too many parts")
    const disposition = parseMediaType(first(p.header, "Content-Disposition"))
    // FormName: only a form-data disposition names its field.
    const name = disposition.mediatype === "form-data" ? (disposition.params?.get("name") ?? "") : ""
    let part: FormPart = { value: utf8Text(p.body), file: new Uint8Array(), filename: "", ctype: "", isFile: false }
    // A filename parameter makes a file part, even when empty (as in Bun).
    const filename = disposition.error === undefined ? disposition.params?.get("filename") : undefined
    if (filename !== undefined) {
      part = { value: "", file: p.body.slice(), filename, ctype: fileTypeOf(filename), isFile: true }
    }
    const list = out.get(name)
    if (list === undefined) out.set(name, [part])
    else list.push(part)
  }
}

/**
 * ReadMultipart: a bounded multipart body's values per field, in order, or why it can't be read. A
 * form with more than MAX_FORM_PARTS parts is refused. include[] and timestamp_granularities[] are
 * repeated fields.
 */
export const readMultipart = (
  contentType: string,
  body: Uint8Array
): { readonly form: Form } | { readonly error: MultipartError } => {
  try {
    return { form: parse(contentType, body) }
  } catch (e) {
    if (e instanceof MultipartError) return { error: e }
    throw e
  }
}
