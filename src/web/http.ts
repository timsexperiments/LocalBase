// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The request and response the pages' handlers read and write. */
import { STATUS_CODES } from "node:http"
import { Effect } from "effect"
import type { Principal } from "../auth/auth.ts"
import { type AuthRequest, readBody } from "../auth/web.ts"
import { type Form, readMultipart } from "../gateway/httpx/multipart.ts"

export class Req {
  readonly method: string
  /** The path as sent, still escaped. */
  readonly rawPath: string
  /** The raw query, without "?". */
  readonly rawQuery: string
  readonly headers: Headers
  readonly host: string
  readonly tls: boolean
  /** The request as the auth layer reads it. */
  readonly auth: AuthRequest
  /** The body limit an upload route sets. */
  bodyLimit = 64 << 10
  /** The route's wildcards ({id}, {id...}). */
  pathValues: Record<string, string> = {}
  /** Who the page acts as, once the route's guard has let the request in. */
  principal: Principal | undefined = undefined
  /** Cookies set during this request, for later renders in it. */
  readonly added = new Map<string, string>()
  /** The posted form, once parsed. */
  postForm: URLSearchParams | undefined = undefined
  /** The body is read once: up to one byte past the first limit, or "failed". */
  private bodyRead: Uint8Array | "failed" | undefined = undefined

  constructor(ar: AuthRequest, tls = false) {
    this.auth = ar
    this.method = ar.method
    const q = ar.url.indexOf("?")
    this.rawPath = q < 0 ? ar.url : ar.url.slice(0, q)
    this.rawQuery = q < 0 ? "" : ar.url.slice(q + 1).replace(/#.*$/, "")
    const h = ar.headers
    if (h instanceof Headers) this.headers = h
    else {
      this.headers = new Headers()
      for (const [k, v] of Object.entries(h)) if (typeof v === "string") this.headers.set(k, v)
    }
    this.host = ar.host
    this.tls = tls
  }

  /** The first value of a query parameter, or "". */
  queryGet(name: string): string {
    return new URLSearchParams(this.rawQuery).get(name) ?? ""
  }

  /** "" for a missing header. */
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
      if (eq < 0 || part.slice(0, eq).trim() !== name) continue
      const v = part.slice(eq + 1).trim()
      return v.length > 1 && v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1) : v
    }
    return undefined
  }

  /**
   * The body, or undefined when it is more than `limit` bytes or could not be read. A body that is
   * too big is never held in memory.
   */
  body(limit: number): Effect.Effect<Uint8Array | undefined> {
    const self = this
    return Effect.gen(function* () {
      if (self.bodyRead === undefined) self.bodyRead = (yield* readBody(self.auth, limit)) ?? "failed"
      const b = self.bodyRead
      return b === "failed" || b.length > limit ? undefined : b
    })
  }

  postFormValue(name: string): string {
    return this.postForm?.get(name) ?? ""
  }

  postFormValues(name: string): Array<string> {
    return this.postForm?.getAll(name) ?? []
  }

  /** A posted field, else the query's. */
  formValue(name: string): string {
    return this.postForm?.get(name) ?? this.queryGet(name)
  }

  /** The parts of a multipart body under the route's limit, `most` of them; undefined when it can't be read. */
  multipartForm(most?: number): Effect.Effect<Form | undefined> {
    const self = this
    return Effect.gen(function* () {
      const contentType = self.header("content-type")
      if (!contentType.toLowerCase().startsWith("multipart/form-data")) return undefined
      const b = yield* self.body(self.bodyLimit)
      if (b === undefined) return undefined
      const res = readMultipart(contentType, b, most)
      return "form" in res ? res.form : undefined
    })
  }

  /** Parses a URL-encoded body of at most `limit` bytes; false when it is too big or unreadable. */
  parseForm(limit: number): Effect.Effect<boolean> {
    const self = this
    return Effect.gen(function* () {
      if (self.postForm !== undefined) return true
      const type = self.header("content-type").split(";")[0]?.trim().toLowerCase()
      if (type !== "application/x-www-form-urlencoded") {
        self.postForm = new URLSearchParams()
        return true
      }
      const b = yield* self.body(limit)
      if (b === undefined) return false
      self.postForm = new URLSearchParams(new TextDecoder().decode(b))
      return true
    })
  }
}

/** A multipart form's text field (a part with an empty file name is one too), or "". */
export const multipartValue = (form: Form, name: string): string => {
  for (const p of form.get(name) ?? []) {
    if (!p.isFile) return p.value
    if (p.filename === "") return new TextDecoder().decode(p.file)
  }
  return ""
}

/** The last element of an uploaded file's name: a path never reaches the API. */
const baseName = (filename: string): string => {
  const trimmed = filename.replace(/\/+$/, "")
  return trimmed === "" ? "/" : trimmed.slice(trimmed.lastIndexOf("/") + 1)
}

/** A multipart field's first file. Browsers write a name's quotes as %22, and leave any other % as it is. */
export const formFile = (
  form: Form,
  name: string
): { readonly filename: string; readonly file: Uint8Array } | undefined => {
  for (const p of form.get(name) ?? []) {
    if (p.isFile && p.filename !== "") return { filename: baseName(p.filename).replaceAll("%22", '"'), file: p.file }
  }
  return undefined
}

/** A response being written. The headers are fixed once the status is written. */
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
    if (!sent.has("content-type") && b.length > 0) sent.set("Content-Type", "text/plain; charset=utf-8")
    this.chunks.push(typeof b === "string" ? new TextEncoder().encode(b) : b)
  }

  get code(): number {
    return this.status === 0 ? 200 : this.status
  }

  bytes(): Uint8Array {
    return new Uint8Array(Buffer.concat(this.chunks))
  }

  text(): string {
    return new TextDecoder().decode(this.bytes())
  }

  toResponse(): Response {
    const status = this.code
    const bodyless = status === 204 || status === 304 || (status >= 100 && status < 200)
    return new Response(bodyless ? null : this.bytes(), { status, headers: this.sent ?? this.headers })
  }
}

export const statusText = (code: number): string => STATUS_CODES[code] ?? ""

/** A plain-text error answer. */
export const httpError = (w: Res, message: string, code: number): void => {
  w.headers.delete("content-length")
  w.headers.set("Content-Type", "text/plain; charset=utf-8")
  w.headers.set("X-Content-Type-Options", "nosniff")
  w.writeHeader(code)
  w.write(message + "\n")
}

export const notFound = (w: Res): void => httpError(w, "404 page not found", 404)

/** Resolves ".", ".." and repeated slashes, and drops a trailing slash. */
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

/**
 * A path of this server as a Location. Characters a path can't hold are escaped, so that a browser
 * can't read a backslash or a control character as the start of another host.
 */
export const locationOf = (target: string): string =>
  target.replace(/[^A-Za-z0-9\-_.~!$&'()*+,/:;=?@%#]+/g, encodeURIComponent)

export const redirect = (w: Res, target: string, status: number): void => {
  w.headers.set("Location", locationOf(target))
  w.writeHeader(status)
}

/** Opens another page after a form, for htmx a real page load. */
export const goTo = (w: Res, r: Req, path: string): void => {
  if (r.header("HX-Request") === "true") {
    w.headers.set("HX-Redirect", path)
    w.writeHeader(204)
    return
  }
  redirect(w, path, 303)
}

/**
 * Serves a body held in memory: Last-Modified when `modified` is set, and one byte range, which
 * Safari needs to play media. A request for several ranges gets the whole body.
 */
export const serveContent = (r: Req, w: Res, body: Uint8Array, modified = 0): void => {
  if (modified > 0) {
    const seconds = Math.floor(modified / 1000) * 1000
    w.headers.set("Last-Modified", new Date(seconds).toUTCString())
    const since = Date.parse(r.header("If-Modified-Since"))
    if (r.header("If-Range") === "" && seconds <= since) {
      w.headers.delete("Content-Type")
      w.headers.delete("Content-Length")
      w.writeHeader(304)
      return
    }
  }
  w.headers.set("Accept-Ranges", "bytes")
  const size = body.length
  const range = /^bytes=\s*(\d*)\s*-\s*(\d*)\s*$/.exec(r.header("Range"))
  const [, from = "", to = ""] = range ?? []
  if (range === null || (from === "" && to === "")) {
    w.headers.set("Content-Length", String(size))
    w.writeHeader(200)
    if (r.method !== "HEAD" && size > 0) w.write(body)
    return
  }
  const start = from === "" ? size - Math.min(Number(to), size) : Number(from)
  const end = from === "" || to === "" ? size - 1 : Math.min(Number(to), size - 1)
  if (start >= size || end < start) {
    w.headers.set("Content-Range", `bytes */${size}`)
    httpError(w, "invalid range: failed to overlap", 416)
    return
  }
  w.headers.set("Content-Range", `bytes ${start}-${end}/${size}`)
  w.headers.set("Content-Length", String(end - start + 1))
  w.writeHeader(206)
  if (r.method !== "HEAD") w.write(body.slice(start, end + 1))
}
