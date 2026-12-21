// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Go's `mime` package, as far as forms need it: ParseMediaType (RFC 2045 parameters, RFC 2231
 * continuations and encodings) and TypeByExtension (Go's built-in table, then the system's, read as
 * Go reads them). Go's rules are kept, so a form reads the same in either build.
 */
import { readFileSync } from "node:fs"

const TSPECIALS = '()<>@,;:\\"/[]?='

const isTSpecial = (c: string): boolean => TSPECIALS.includes(c)

const isTokenChar = (c: string): boolean => {
  const code = c.charCodeAt(0)
  return code > 0x20 && code < 0x7f && !isTSpecial(c)
}

const isToken = (s: string): boolean => s !== "" && [...s].every(isTokenChar)

/** unicode.IsSpace, for the leading space Go trims. */
const SPACE = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/u

const trimLeftSpace = (s: string): string => s.replace(SPACE, "")

const SPACE_END = /[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/u

/** strings.TrimSpace: Go's white space, which leaves U+FEFF alone (String.prototype.trim does not). */
const trimSpace = (s: string): string => trimLeftSpace(s).replace(SPACE_END, "")

const consumeToken = (v: string): readonly [string, string] => {
  let i = 0
  while (i < v.length && isTokenChar(v[i] ?? "")) i++
  return [v.slice(0, i), v.slice(i)]
}

const consumeValue = (v: string): readonly [string, string] => {
  if (v === "") return ["", v]
  if (v[0] !== '"') return consumeToken(v)
  let out = ""
  for (let i = 1; i < v.length; i++) {
    const r = v[i] ?? ""
    if (r === '"') return [out, v.slice(i + 1)]
    // MSIE sends a full file path without escaping its backslashes: only an escaped tspecial is unescaped.
    if (r === "\\" && i + 1 < v.length && isTSpecial(v[i + 1] ?? "")) {
      out += v[i + 1]
      i++
      continue
    }
    if (r === "\r" || r === "\n") return ["", v]
    out += r
  }
  // No end quote.
  return ["", v]
}

const consumeMediaParam = (v: string): readonly [string, string, string] => {
  let rest = trimLeftSpace(v)
  if (!rest.startsWith(";")) return ["", "", v]
  rest = trimLeftSpace(rest.slice(1))
  let param: string
  ;[param, rest] = consumeToken(rest)
  param = param.toLowerCase()
  if (param === "") return ["", "", v]
  rest = trimLeftSpace(rest)
  if (!rest.startsWith("=")) return ["", "", v]
  rest = trimLeftSpace(rest.slice(1))
  const [value, rest2] = consumeValue(rest)
  if (value === "" && rest2 === rest) return ["", "", v]
  return [param, value, rest2]
}

const checkMediaTypeDisposition = (s: string): string | undefined => {
  const [typ, rest] = consumeToken(s)
  if (typ === "") return "mime: no media type"
  if (rest === "") return undefined
  if (!rest.startsWith("/")) return "mime: expected slash after first token"
  const [subtype, after] = consumeToken(rest.slice(1))
  if (subtype === "") return "mime: expected token after slash"
  if (after !== "") return "mime: unexpected content after media subtype"
  return undefined
}

const isHex = (c: string) => /^[0-9A-Fa-f]$/.test(c)

/** percentHexUnescape, on the string's UTF-8 bytes; undefined for a bad escape. */
const percentHexUnescape = (s: string): string | undefined => {
  const bytes = Buffer.from(s, "utf8")
  const out: Array<number> = []
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] ?? 0
    if (b !== 0x25) {
      out.push(b)
      continue
    }
    const h = String.fromCharCode(bytes[i + 1] ?? 0, bytes[i + 2] ?? 0)
    if (i + 2 >= bytes.length || !isHex(h[0] ?? "") || !isHex(h[1] ?? "")) return undefined
    out.push(parseInt(h, 16))
    i += 2
  }
  return Buffer.from(out).toString("utf8")
}

const decode2231Enc = (v: string): string | undefined => {
  const parts = v.split("'")
  if (parts.length < 3) return undefined
  const charset = (parts[0] ?? "").toLowerCase()
  if (charset === "") return undefined
  if (charset !== "us-ascii" && charset !== "utf-8") return undefined
  // The rest past the second quote, as SplitN(v, "'", 3) keeps it.
  return percentHexUnescape(parts.slice(2).join("'"))
}

export interface MediaType {
  readonly mediatype: string
  /** undefined when a parameter was malformed (ErrInvalidMediaParameter): the type is still given. */
  readonly params: ReadonlyMap<string, string> | undefined
  readonly error: string | undefined
}

/** mime.ParseMediaType, on a header decoded as UTF-8. */
export const parseMediaType = (input: string): MediaType => {
  const semi = input.indexOf(";")
  const base = semi < 0 ? input : input.slice(0, semi)
  const mediatype = trimSpace(base.toLowerCase())
  const bad = checkMediaTypeDisposition(mediatype)
  if (bad !== undefined) return { mediatype: "", params: undefined, error: bad }
  const params = new Map<string, string>()
  const continuation = new Map<string, Map<string, string>>()
  let v = input.slice(base.length)
  while (v.length > 0) {
    v = trimLeftSpace(v)
    if (v.length === 0) break
    const [key, value, rest] = consumeMediaParam(v)
    if (key === "") {
      // Ignore trailing semicolons.
      if (trimSpace(rest) === ";") break
      return { mediatype, params: undefined, error: "mime: invalid media parameter" }
    }
    let pmap = params
    const star = key.indexOf("*")
    if (star >= 0) {
      const baseName = key.slice(0, star)
      let m = continuation.get(baseName)
      if (m === undefined) {
        m = new Map()
        continuation.set(baseName, m)
      }
      pmap = m
    }
    const existing = pmap.get(key)
    if (existing !== undefined && existing !== value) {
      return { mediatype: "", params: undefined, error: "mime: duplicate parameter name" }
    }
    pmap.set(key, value)
    v = rest
  }
  for (const [key, pieces] of continuation) {
    const single = pieces.get(key + "*")
    if (single !== undefined) {
      const dec = decode2231Enc(single)
      if (dec !== undefined) params.set(key, dec)
      continue
    }
    let buf = ""
    let valid = false
    for (let n = 0; ; n++) {
      const simple = `${key}*${n}`
      const plain = pieces.get(simple)
      if (plain !== undefined) {
        valid = true
        buf += plain
        continue
      }
      const encoded = pieces.get(simple + "*")
      if (encoded === undefined) break
      valid = true
      if (n === 0) {
        const dec = decode2231Enc(encoded)
        if (dec !== undefined) buf += dec
      } else {
        buf += percentHexUnescape(encoded) ?? ""
      }
    }
    if (valid) params.set(key, buf)
  }
  return { mediatype, params, error: undefined }
}

/** FormatMediaType, for the types read from a system table. */
const formatMediaType = (t: string, params: ReadonlyMap<string, string>): string => {
  const slash = t.indexOf("/")
  if (slash < 0 ? !isToken(t) : !isToken(t.slice(0, slash)) || !isToken(t.slice(slash + 1))) return ""
  let b = t.toLowerCase()
  for (const k of [...params.keys()].sort()) {
    const value = params.get(k) ?? ""
    if (!isToken(k)) return ""
    b += "; " + k.toLowerCase() + "="
    b += isToken(value) ? value : '"' + value.replace(/["\\]/g, (c) => "\\" + c) + '"'
  }
  return b
}

// Keep these extension mappings in sync with Go 1.26.11 mime.TypeByExtension.
// A Linux globs2 database only supplies extensions absent from this table.
const BUILTIN: ReadonlyArray<readonly [string, string]> = [
  [".ai", "application/postscript"],
  [".apk", "application/vnd.android.package-archive"],
  [".apng", "image/apng"],
  [".avif", "image/avif"],
  [".bin", "application/octet-stream"],
  [".bmp", "image/bmp"],
  [".com", "application/octet-stream"],
  [".css", "text/css; charset=utf-8"],
  [".csv", "text/csv; charset=utf-8"],
  [".doc", "application/msword"],
  [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  [".ehtml", "text/html; charset=utf-8"],
  [".eml", "message/rfc822"],
  [".eps", "application/postscript"],
  [".exe", "application/octet-stream"],
  [".flac", "audio/flac"],
  [".gif", "image/gif"],
  [".gz", "application/gzip"],
  [".htm", "text/html; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/vnd.microsoft.icon"],
  [".ics", "text/calendar; charset=utf-8"],
  [".jfif", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json"],
  [".m4a", "audio/mp4"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".mp3", "audio/mpeg"],
  [".mp4", "video/mp4"],
  [".oga", "audio/ogg"],
  [".ogg", "audio/ogg"],
  [".ogv", "video/ogg"],
  [".opus", "audio/ogg"],
  [".pdf", "application/pdf"],
  [".pjp", "image/jpeg"],
  [".pjpeg", "image/jpeg"],
  [".png", "image/png"],
  [".ppt", "application/vnd.ms-powerpoint"],
  [".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  [".ps", "application/postscript"],
  [".rdf", "application/rdf+xml"],
  [".rtf", "application/rtf"],
  [".shtml", "text/html; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".text", "text/plain; charset=utf-8"],
  [".tif", "image/tiff"],
  [".tiff", "image/tiff"],
  [".txt", "text/plain; charset=utf-8"],
  [".vtt", "text/vtt; charset=utf-8"],
  [".wasm", "application/wasm"],
  [".wav", "audio/wav"],
  [".webm", "audio/webm"],
  [".webp", "image/webp"],
  [".xbl", "text/xml; charset=utf-8"],
  [".xbm", "image/x-xbitmap"],
  [".xht", "application/xhtml+xml"],
  [".xhtml", "application/xhtml+xml"],
  [".xls", "application/vnd.ms-excel"],
  [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  [".xml", "text/xml; charset=utf-8"],
  [".xsl", "text/xml; charset=utf-8"],
  [".zip", "application/zip"]
]

/** Where Go looks on Unix: a shared-mime-info database first, else every mime.types it finds. */
export const MIME_GLOBS = ["/usr/local/share/mime/globs2", "/usr/share/mime/globs2"]
export const TYPE_FILES = [
  "/etc/mime.types",
  "/etc/apache2/mime.types",
  "/etc/apache/mime.types",
  "/etc/httpd/conf/mime.types"
]

interface Table {
  readonly exact: Map<string, string>
  readonly lower: Map<string, string>
}

const setExtensionType = (t: Table, extension: string, mimeType: string): void => {
  const parsed = parseMediaType(mimeType)
  if (parsed.error !== undefined) return
  let typ = mimeType
  const params = new Map(parsed.params ?? [])
  if (mimeType.startsWith("text/") && (params.get("charset") ?? "") === "") {
    params.set("charset", "utf-8")
    typ = formatMediaType(mimeType, params)
  }
  t.exact.set(extension, typ)
  t.lower.set(extension.toLowerCase(), typ)
}

const readLines = (file: string): Array<string> | undefined => {
  try {
    return readFileSync(file, "utf8").split(/\r?\n/)
  } catch {
    return undefined
  }
}

/** Go's table: the built-in types, then the system's (globs2 keeps what is already known; mime.types overrides). */
export const loadTable = (
  globs: ReadonlyArray<string> = MIME_GLOBS,
  typeFiles: ReadonlyArray<string> = TYPE_FILES
): Table => {
  const t: Table = { exact: new Map(), lower: new Map() }
  for (const [ext, typ] of BUILTIN) {
    t.exact.set(ext, typ)
    t.lower.set(ext, typ)
  }
  for (const file of globs) {
    const lines = readLines(file)
    if (lines === undefined) continue
    for (const line of lines) {
      const fields = line.split(":")
      const glob = fields[2] ?? ""
      if (fields.length < 3 || (fields[0] ?? "").length < 1 || glob.length < 3) continue
      if ((fields[0] ?? "").startsWith("#") || glob[0] !== "*" || glob[1] !== ".") continue
      const extension = glob.slice(1)
      if (/[?*[]/.test(extension) || t.exact.has(extension)) continue
      setExtensionType(t, extension, fields[1] ?? "")
    }
    return t
  }
  for (const file of typeFiles) {
    for (const line of readLines(file) ?? []) {
      const fields = line
        .trim()
        .split(/\s+/)
        .filter((f) => f !== "")
      const first = fields[0]
      if (fields.length <= 1 || first === undefined || first.startsWith("#")) continue
      for (const ext of fields.slice(1)) {
        if (ext.startsWith("#")) break
        setExtensionType(t, "." + ext, first)
      }
    }
  }
  return t
}

let table: Table | undefined

/** mime.TypeByExtension: ext with its dot; "" when unknown. */
export const typeByExtension = (ext: string): string => {
  table ??= loadTable()
  return table.exact.get(ext) ?? table.lower.get(ext.toLowerCase()) ?? ""
}

/**
 * fileTypeOf: an uploaded file's type, from its filename's extension ("" for none or an unknown one),
 * as Bun's File.type gave it in TS.
 */
export const fileTypeOf = (name: string): string => {
  const i = name.lastIndexOf(".")
  if (i <= 0 || i === name.length - 1) return ""
  const ext = name.slice(i + 1).toLowerCase()
  switch (ext) {
    case "png":
      return "image/png"
    case "jpg":
    case "jpeg":
    case "jpe":
      return "image/jpeg"
  }
  return typeByExtension("." + ext)
}
