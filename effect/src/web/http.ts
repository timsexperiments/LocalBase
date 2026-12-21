// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The request and response the UI's handlers read and write: a small stand-in for Go's
 * *http.Request and http.ResponseWriter, so the handlers keep Go's shape, plus net/http's answers
 * the UI relies on byte for byte (http.Error, http.Redirect, http.NotFound).
 */
import { Effect } from "effect"
import type { Principal } from "../auth/auth.ts"
import { type AuthRequest, readBody } from "../auth/web.ts"
import { utf8Text } from "../gateway/httpx/gojson.ts"
import { parseMediaType } from "../gateway/httpx/mediatype.ts"
import { type Form, readMultipart } from "../gateway/httpx/multipart.ts"

/** A request as the UI's handlers see it. */
export class Req {
  readonly method: string
  /** The path, unescaped (Go's URL.Path). */
  readonly path: string
  /** The raw query, without "?". */
  readonly rawQuery: string
  readonly headers: Headers
  /** The Host the request names. */
  readonly host: string
  /** The request came over TLS. */
  readonly tls: boolean
  /** The peer, "ip:port". */
  readonly remoteAddr: string
  /** The request as the auth layer reads it. */
  readonly auth: AuthRequest
  /** The body limit an upload route sets (Go's MaxBytesReader). */
  bodyLimit = 64 << 10
  /** The route's wildcards ({id}, {id...}). */
  pathValues: Record<string, string> = {}
  /** Who the page acts as, once `need` has let the request in (Go's ctxKey). */
  principal: Principal | undefined = undefined
  /** Cookies set for later renders in this request (Go's r.AddCookie). */
  readonly added = new Map<string, string>()
  /** The parsed form (Go's r.ParseForm): the body's fields, then the query's. */
  postForm: URLSearchParams | undefined = undefined
  /** Whether ParseForm succeeded. */
  private formOK = true
  /**
   * The body as far as it was read: up to one byte past the limit of the first read, or "failed" when
   * it could not be read. As with Go's MaxBytesReader, the body is read once.
   */
  private bodyRead: Uint8Array | "failed" | undefined = undefined
  /** The path as sent, escaped. */
  readonly rawPath: string

  constructor(ar: AuthRequest, tls = false) {
    this.auth = ar
    this.method = ar.method
    const url = ar.url
    const q = url.indexOf("?")
    this.rawPath = q < 0 ? url : url.slice(0, q)
    this.rawQuery = q < 0 ? "" : url.slice(q + 1).replace(/#.*$/, "")
    this.path = unescapePath(this.rawPath)
    const h = ar.headers
    if (h instanceof Headers) this.headers = h
    else {
      this.headers = new Headers()
      for (const [k, v] of Object.entries(h)) if (typeof v === "string") this.headers.set(k, v)
    }
    this.host = ar.host
    this.tls = tls
    this.remoteAddr = ar.remoteAddr ?? ""
  }

  /** The URL's query (Go's r.URL.Query()). */
  query(): URLSearchParams {
    return new URLSearchParams(this.rawQuery)
  }

  /** The first value of a query parameter, or "". */
  queryGet(name: string): string {
    return this.query().get(name) ?? ""
  }

  /** A header's value, or "". */
  header(name: string): string {
    return this.headers.get(name) ?? ""
  }

  pathValue(name: string): string {
    return this.pathValues[name] ?? ""
  }

  /** The value of a cookie, including one this request added. */
  cookie(name: string): string | undefined {
    const added = this.added.get(name)
    if (added !== undefined) return added
    for (const part of this.header("cookie").split(";")) {
      const eq = part.indexOf("=")
      if (eq < 0) continue
      if (part.slice(0, eq).trim() === name) {
        let v = part.slice(eq + 1).trim()
        if (v.length > 1 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1)
        return v
      }
    }
    return undefined
  }

  /**
   * The body under Go's http.MaxBytesReader: read whole, or undefined when it is more than limit
   * bytes or could not be read. Reading stops one byte past the limit, so a body that is too big is
   * never held in memory.
   */
  body(limit: number): Effect.Effect<Uint8Array | undefined> {
    const self = this
    return Effect.gen(function* () {
      if (self.bodyRead === undefined) self.bodyRead = (yield* readBody(self.auth, limit)) ?? "failed"
      const b = self.bodyRead
      return b === "failed" || b.length > limit ? undefined : b
    })
  }

  /** Go's PostFormValue: the body's field, or "". Needs the form parsed. */
  postFormValue(name: string): string {
    return this.postForm?.get(name) ?? ""
  }

  /** All of a body field's values. */
  postFormValues(name: string): Array<string> {
    return this.postForm?.getAll(name) ?? []
  }

  /** Go's FormValue: the body's field, else the query's. */
  formValue(name: string): string {
    const v = this.postForm?.get(name)
    if (v !== undefined && v !== null) return v
    return this.queryGet(name)
  }

  /**
   * Go's ParseMultipartForm under the route's body limit: the form's parts by field, or undefined
   * when the body is too big, isn't multipart or can't be read, or the query is malformed (Go parses
   * it first, through ParseForm). Read its fields with {@link multipartValue} and {@link formFile}.
   */
  multipartForm(): Effect.Effect<Form | undefined> {
    const self = this
    return Effect.gen(function* () {
      if (!parseQuery(self.rawQuery).ok) return undefined
      const b = yield* self.body(self.bodyLimit)
      if (b === undefined) return undefined
      const ct = self.header("content-type")
      if (!ct.toLowerCase().startsWith("multipart/form-data")) return undefined
      const res = readMultipart(ct, b)
      return "form" in res ? res.form : undefined
    })
  }

  /**
   * Go's ParseForm over a body of at most limit bytes: false where Go's fails, for a body that is too
   * big or can't be read, a malformed Content-Type, or a body or query that url.ParseQuery refuses
   * (a bad escape, a ';' separator). The fields that did parse are kept, as in Go.
   */
  parseForm(limit: number): Effect.Effect<boolean> {
    const self = this
    return Effect.gen(function* () {
      if (self.postForm !== undefined) return self.formOK
      let ok = true
      let post = new URLSearchParams()
      if (self.method === "POST" || self.method === "PUT" || self.method === "PATCH") {
        const mt = parseMediaType(self.header("content-type") || "application/octet-stream")
        if (mt.error !== undefined) ok = false
        if (mt.mediatype === "application/x-www-form-urlencoded") {
          const b = yield* self.body(limit)
          if (b === undefined) ok = false
          else {
            const q = parseQuery(new TextDecoder().decode(b))
            post = q.values
            if (!q.ok) ok = false
          }
        }
      }
      if (!parseQuery(self.rawQuery).ok) ok = false
      self.postForm = post
      self.formOK = ok
      return ok
    })
  }

  /**
   * Go's r.FormValue after ParseMultipartForm: r.Form holds the query's values first, then the
   * form's, so a field in both is the query's. A part with an empty filename is a value in Go.
   */
  multipartValue(form: Form, name: string): string {
    const q = parseQuery(this.rawQuery).values
    if (q.has(name)) return q.get(name) ?? ""
    for (const p of form.get(name) ?? []) {
      if (!p.isFile) return p.value
      if (p.filename === "") return utf8Text(p.file)
    }
    return ""
  }
}

/**
 * Go's mime/multipart Part.FileName: the filename's last path element (filepath.Base), or "" when
 * there is none.
 */
export const goFileName = (filename: string): string => {
  if (filename === "") return ""
  const trimmed = filename.replace(/\/+$/, "")
  if (trimmed === "") return "/"
  return trimmed.slice(trimmed.lastIndexOf("/") + 1)
}

/**
 * Go's r.FormFile after ParseMultipartForm: the field's first file, named by Part.FileName. A part
 * whose filename is empty is a value in Go, not a file.
 */
export const formFile = (
  form: Form,
  name: string
): { readonly filename: string; readonly file: Uint8Array } | undefined => {
  for (const p of form.get(name) ?? []) {
    if (p.isFile && p.filename !== "") return { filename: goFileName(p.filename), file: p.file }
  }
  return undefined
}

/** Go's url.QueryUnescape (or undefined where it fails): '+' is a space, '%' takes two hex digits. */
const queryUnescape = (s: string): string | undefined => {
  if (!s.includes("%") && !s.includes("+")) return s
  const b = new TextEncoder().encode(s)
  const out: Array<number> = []
  for (let i = 0; i < b.length; i++) {
    const c = b[i] as number
    if (c === 0x2b) out.push(0x20)
    else if (c === 0x25) {
      const hex = String.fromCharCode(b[i + 1] ?? 0, b[i + 2] ?? 0)
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return undefined
      out.push(parseInt(hex, 16))
      i += 2
    } else out.push(c)
  }
  return new TextDecoder().decode(new Uint8Array(out))
}

/**
 * Go's url.ParseQuery: the pairs that parse, and ok false when any did not (a ';' in a pair, a bad
 * escape), where Go returns its first error.
 */
export const parseQuery = (s: string): { readonly values: URLSearchParams; readonly ok: boolean } => {
  const values = new URLSearchParams()
  let ok = true
  for (const pair of s.split("&")) {
    if (pair.includes(";")) {
      ok = false
      continue
    }
    if (pair === "") continue
    const eq = pair.indexOf("=")
    const key = queryUnescape(eq < 0 ? pair : pair.slice(0, eq))
    if (key === undefined) {
      ok = false
      continue
    }
    const value = queryUnescape(eq < 0 ? "" : pair.slice(eq + 1))
    if (value === undefined) {
      ok = false
      continue
    }
    values.append(key, value)
  }
  return { values, ok }
}

const unescapePath = (p: string): string => {
  try {
    return decodeURIComponent(p.replace(/%(?![0-9a-fA-F]{2})/g, "%25"))
  } catch {
    return p
  }
}

/**
 * A response being written (Go's ResponseWriter, recorded). As in Go, the headers are fixed when the
 * status is written: a header set after WriteHeader is not sent.
 */
export class Res {
  status = 0
  readonly headers = new Headers()
  private sent: Headers | undefined
  private readonly chunks: Array<Uint8Array> = []

  writeHeader(status: number): void {
    if (this.status !== 0) return
    this.status = status
    this.sent = new Headers(this.headers)
  }

  write(b: string | Uint8Array): void {
    this.writeHeader(200)
    const sent = this.sent as Headers
    if (this.chunks.length === 0 && !sent.has("content-type") && b.length > 0) {
      sent.set("Content-Type", sniff(typeof b === "string" ? b : new TextDecoder().decode(b.slice(0, 512))))
    }
    this.chunks.push(typeof b === "string" ? new TextEncoder().encode(b) : b)
  }

  get code(): number {
    return this.status === 0 ? 200 : this.status
  }

  /** The headers as sent. */
  get header(): Headers {
    return this.sent ?? this.headers
  }

  bytes(): Uint8Array {
    const n = this.chunks.reduce((a, c) => a + c.length, 0)
    const out = new Uint8Array(n)
    let off = 0
    for (const c of this.chunks) {
      out.set(c, off)
      off += c.length
    }
    return out
  }

  text(): string {
    return new TextDecoder().decode(this.bytes())
  }

  toResponse(): Response {
    const status = this.code
    const bodyless = status === 204 || status === 304 || (status >= 100 && status < 200)
    return new Response(bodyless ? null : this.bytes(), { status, headers: this.header })
  }
}

/** What Go's DetectContentType says of the UI's own bodies (text or HTML). */
const sniff = (s: string): string => {
  const t = s
    .replace(/^[\t\n\f\r ]+/, "")
    .slice(0, 14)
    .toLowerCase()
  if (t.startsWith("<!doctype html") || t.startsWith("<html") || t.startsWith("<head") || t.startsWith("<body")) {
    return "text/html; charset=utf-8"
  }
  return "text/plain; charset=utf-8"
}

const STATUS_TEXT: Record<number, string> = {
  200: "OK",
  204: "No Content",
  301: "Moved Permanently",
  302: "Found",
  303: "See Other",
  307: "Temporary Redirect",
  308: "Permanent Redirect",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  409: "Conflict",
  410: "Gone",
  413: "Request Entity Too Large",
  415: "Unsupported Media Type",
  422: "Unprocessable Entity",
  429: "Too Many Requests",
  499: "",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout"
}

/** Go's http.StatusText. */
export const statusText = (code: number): string => STATUS_TEXT[code] ?? ""

/** Go's http.Error: a plain-text answer. */
export const httpError = (w: Res, message: string, code: number): void => {
  w.headers.delete("content-length")
  w.headers.set("Content-Type", "text/plain; charset=utf-8")
  w.headers.set("X-Content-Type-Options", "nosniff")
  w.writeHeader(code)
  w.write(message + "\n")
}

/** Go's http.NotFound. */
export const notFound = (w: Res): void => httpError(w, "404 page not found", 404)

const hexEscapeNonASCII = (s: string): string => {
  let out = ""
  for (const b of new TextEncoder().encode(s)) {
    out += b >= 0x80 ? "%" + b.toString(16).padStart(2, "0") : String.fromCharCode(b)
  }
  return out
}

const htmlEscape = (s: string): string =>
  s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&#34;" : "&#39;"
  )

/** Go's path.Clean. */
export const cleanPath = (p: string): string => {
  if (p === "") return "."
  const rooted = p.startsWith("/")
  const out: Array<string> = []
  for (const part of p.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop()
      else if (!rooted) out.push("..")
      continue
    }
    out.push(part)
  }
  const s = (rooted ? "/" : "") + out.join("/")
  return s === "" ? (rooted ? "/" : ".") : s
}

/** Go's http.Redirect for the UI's own paths. */
export const redirect = (w: Res, r: Req, target: string, code: number): void => {
  let url = target
  if (url.startsWith("/") && !url.startsWith("//")) {
    let query = ""
    const i = url.indexOf("?")
    if (i !== -1) {
      query = url.slice(i)
      url = url.slice(0, i)
    }
    const trailing = url.endsWith("/")
    url = cleanPath(url)
    if (trailing && !url.endsWith("/")) url += "/"
    url += query
  }
  w.headers.set("Location", hexEscapeNonASCII(url))
  if (r.method === "GET" || r.method === "HEAD") w.headers.set("Content-Type", "text/html; charset=utf-8")
  w.writeHeader(code)
  // Go's Fprintln of a body that already ends in a newline.
  if (r.method === "GET") w.write(`<a href="${htmlEscape(url)}">${statusText(code)}</a>.\n\n`)
}

/** Go's url.PathEscape. */
export const pathEscape = (s: string): string => {
  let out = ""
  for (const b of new TextEncoder().encode(s)) {
    const c = String.fromCharCode(b)
    if (/[A-Za-z0-9\-_.~$&+=:@]/.test(c)) out += c
    else out += "%" + b.toString(16).toUpperCase().padStart(2, "0")
  }
  return out
}

/** Go's url.QueryEscape. */
export const queryEscape = (s: string): string => {
  let out = ""
  for (const b of new TextEncoder().encode(s)) {
    const c = String.fromCharCode(b)
    if (/[A-Za-z0-9\-_.~]/.test(c)) out += c
    else if (c === " ") out += "+"
    else out += "%" + b.toString(16).toUpperCase().padStart(2, "0")
  }
  return out
}

/** Go's http.TimeFormat of ms since the epoch. */
const httpDate = (ms: number): string => new Date(Math.floor(ms / 1000) * 1000).toUTCString()

/**
 * Go's http.ServeContent for a body in memory: Last-Modified and If-Modified-Since when modtime is
 * set, and one byte range (bytes=a-b, a-, -n), which Safari needs to play media. A request for
 * several ranges gets the whole body.
 */
export const serveContent = (r: Req, w: Res, body: Uint8Array, modtime = 0): void => {
  if (modtime > 0) {
    w.headers.set("Last-Modified", httpDate(modtime))
    const since = Date.parse(r.header("If-Modified-Since"))
    if (r.header("If-Range") === "" && !Number.isNaN(since) && Math.floor(modtime / 1000) * 1000 <= since) {
      w.headers.delete("Content-Type")
      w.headers.delete("Content-Length")
      w.writeHeader(304)
      return
    }
  }
  w.headers.set("Accept-Ranges", "bytes")
  const size = body.length
  const range = r.header("Range")
  if (range !== "" && range.startsWith("bytes=") && !range.includes(",")) {
    const spec = range.slice(6).trim()
    const dash = spec.indexOf("-")
    const a = spec.slice(0, dash).trim()
    const b = spec.slice(dash + 1).trim()
    let start = -1
    let end = -1
    if (dash >= 0 && a === "" && /^\d+$/.test(b)) {
      const n = Math.min(Number(b), size)
      start = size - n
      end = size - 1
    } else if (dash >= 0 && /^\d+$/.test(a) && (b === "" || /^\d+$/.test(b))) {
      start = Number(a)
      end = b === "" ? size - 1 : Math.min(Number(b), size - 1)
    }
    if (start < 0 || start >= size || end < start) {
      w.headers.set("Content-Range", `bytes */${size}`)
      httpError(w, "invalid range: failed to overlap", 416)
      return
    }
    w.headers.set("Content-Range", `bytes ${start}-${end}/${size}`)
    w.headers.set("Content-Length", String(end - start + 1))
    w.writeHeader(206)
    if (r.method !== "HEAD") w.write(body.slice(start, end + 1))
    return
  }
  w.headers.set("Content-Length", String(size))
  w.writeHeader(200)
  if (r.method !== "HEAD" && size > 0) w.write(body)
}
