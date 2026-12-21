// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The server-rendered browser UI's core (internal/web/web.go, csrf.go, localsignin.go, gauge.go,
 * the guards of imports.go and lab.go): what it depends on, its pages and assets, who a request
 * is, the guards every route runs, rendering, CSRF and the memory strip. The routes and the pages'
 * handlers live beside it; {@link makeUI} in ui.ts puts them together.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { gzipSync } from "node:zlib"
import { Effect } from "effect"
import * as Auth from "../auth/auth.ts"
import { LOCAL_ONCE_PATH, LOCAL_REDEEM_SCRIPT, localRequest } from "../auth/local.ts"
import { lookupFailed } from "../auth/lookup.ts"
import type { AuthRequest } from "../auth/web.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { CAPABILITY_LABELS } from "../catalog/annotations.ts"
import type { Library } from "../library/library.ts"
import type { Controller } from "../memory/controller.ts"
import type { DefaultChoice, Snapshot } from "../runtime/llm.ts"
import type { LLMPlan } from "../runtime/plan.ts"
import type { Config } from "../store/config.ts"
import type { Store } from "../store/store.ts"
import type { Voice } from "../voices/voices.ts"
import { STATIC_FILES, TEMPLATE_FILES, THEME_CSS } from "./assets.ts"
import * as F from "./funcs.ts"
import { Req, Res, httpError, notFound, redirect, statusText as statusTextOf } from "./http.ts"
import { Templates, type TemplateFunc } from "./template/exec.ts"
import { JS, sprintf } from "./template/values.ts"

// ---- dependencies

/** An in-process API response (Go's APIResult). */
export interface APIResult {
  readonly status: number
  readonly headers?: Headers | undefined
  readonly body: Uint8Array
}

/** What the UI reads of the LLM runtime (runtime.LLM). */
export interface LLMView {
  config(): Config
  defaultModel(decision: boolean): Effect.Effect<DefaultChoice>
  running(): { readonly modelId: string; readonly plan: LLMPlan | undefined; readonly active: number }
  snapshot(): Snapshot
  /** The launch plan of a model (runtime.LLM.Plan); absent when the runtime has none. */
  plan?(modelId: string): Effect.Effect<LLMPlan, unknown>
}

/** What the UI needs from the gateway (Go's Deps). */
export interface Deps {
  readonly store?: Store | undefined
  readonly catalog?: Catalog | undefined
  readonly llm?: LLMView | undefined
  readonly memory?: Controller | undefined
  readonly noAuth?: boolean | undefined
  readonly rootDir?: string | undefined
  /** The signed-in browser identity of a request (undefined when none). */
  readonly principal?: ((r: AuthRequest) => Effect.Effect<Auth.Principal | undefined>) | undefined
  /** Browser access is configured (ui-access.json). */
  readonly signInEnabled?: boolean | undefined
  /** Where a Cloudflare Access session signs out ("" otherwise). */
  readonly logoutURL?: string | undefined
  /** Models, imports and backend selection. */
  readonly library?: Library | undefined
  /** Runs an API route in-process as the signed-in person. */
  readonly call?:
    | ((
        p: Auth.Principal | undefined,
        method: string,
        path: string,
        contentType: string,
        body: Uint8Array | undefined
      ) => Effect.Effect<APIResult>)
    | undefined
  /** Lists stored custom voices. */
  readonly voices?: (() => Effect.Effect<ReadonlyArray<Voice>, unknown>) | undefined
  /** Where the gateway listens, for Connect's address. */
  readonly listenAddr?: (() => string) | undefined
  /** Receives audit events and what an import warns of. */
  readonly log?:
    ((level: "info" | "warn" | "error", message: string, attrs: Record<string, unknown>) => void) | undefined
}

// ---- the embedded files

/** An embedded asset's version: the start of a hash of its content. */
export const assetVersion = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex").slice(0, 12)

const staticPaths = new Map(STATIC_FILES)
const staticBytes = new Map<string, Uint8Array>()
const assetVer = new Map<string, string>()

/** Read only requested embedded assets. API-only processes need no scripts or fonts. */
export const staticFile = (name: string): Uint8Array | undefined => {
  const cached = staticBytes.get(name)
  if (cached !== undefined) return cached
  const path = staticPaths.get(name)
  if (path === undefined) return undefined
  const bytes = readFileSync(path)
  staticBytes.set(name, bytes)
  return bytes
}

/** Every embedded static file's name. */
export const staticNames = (): Array<string> => [...staticPaths.keys()]

/** An asset's version ("" for none). */
export const versionOf = (name: string): string => {
  const cached = assetVer.get(name)
  if (cached !== undefined) return cached
  const bytes = staticFile(name)
  if (bytes === undefined) return ""
  const version = assetVersion(bytes)
  assetVer.set(name, version)
  return version
}

/** The app's style sheet with its version: the link every page and auth's sign-in pages use. */
export const stylesheetURL = (): string => "/app/assets/app.css?v=" + versionOf("app.css")

/** themeColor reads the browser bar's color from the theme file. */
export const themeColor = (scheme: string): string => {
  const m = new RegExp(`theme-color ${scheme.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: (#[0-9a-fA-F]{6})`).exec(
    THEME_CSS
  )
  return m === null ? "" : (m[1] as string)
}

// ---- principals as templates see them

/** A principal with Go's field names, for templates. */
export interface PrincipalView {
  readonly Kind: string
  readonly ID: string
  readonly Name: string
  readonly Permissions: ReadonlyArray<string>
  readonly Can: (perm: string) => boolean
}

export const principalView = (p: Auth.Principal): PrincipalView => ({
  Kind: p.kind,
  ID: p.id,
  Name: p.name,
  Permissions: p.permissions,
  Can: (perm: string) => Auth.can(p, perm)
})

// ---- the pages

export const PAGES = [
  "library",
  "running",
  "get",
  "details",
  "forbidden",
  "import",
  "backends",
  "lab",
  "studio",
  "voices",
  "chat",
  "settings",
  "admin",
  "welcome",
  "notfound",
  "noaccess",
  "connect",
  "usage"
] as const

const templateFuncs: Record<string, TemplateFunc> = {
  gaugeSegments: F.gaugeSegments,
  themeColor,
  asset: (name: string) => `/app/assets/${name}?v=${versionOf(name)}`,
  gb: F.gb,
  size: F.sizeText,
  capability: (id: string) => CAPABILITY_LABELS[id] ?? id,
  num: F.num,
  gib: F.gibText,
  seconds: (ms: number) => ms / 1000,
  list: (...v: Array<string>) => v,
  dict: (...kv: Array<unknown>) => {
    const m: Record<string, unknown> = {}
    for (let i = 0; i + 1 < kv.length; i += 2) m[String(kv[i])] = kv[i + 1]
    return m
  },
  section: F.section,
  lower: (s: string) => s.toLowerCase(),
  canAdmin: (p: PrincipalView | undefined) =>
    p !== undefined && p !== null && (p.Can("access:read") || p.Can("keys:read")),
  initial: F.initial,
  firstWords: F.firstWords,
  studioName: (tool: string) => STUDIO_NAMES[tool] ?? "",
  uses: F.usesText,
  mayDetail: F.mayNotFitDetail,
  aboutGib: F.aboutGib,
  pct: F.pct
}

/** A catalog capability for people: "Image editing", not "image-to-image" (catalog.CapabilityLabels). */
export { CAPABILITY_LABELS }

export const STUDIO_NAMES: Readonly<Record<string, string>> = {
  image: "Image",
  video: "Video",
  speech: "Speech",
  transcribe: "Transcribe",
  decisions: "Decisions",
  search: "Search"
}

const source = (name: string) => ({ name, text: TEMPLATE_FILES[name] ?? "" })

// ---- the UI

export type Handler = (u: UI, r: Req, w: Res) => Effect.Effect<void>

const CSP =
  "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"

const csrfKeys = new Map<string, Uint8Array>()

export const CSRF_COOKIE = "lb_csrf"
export const CSRF_HEADER = "X-Csrf-Token"

/** A page's data: Go's map[string]any. */
export type Data = Record<string, unknown>

export class UI {
  readonly pages = new Map<string, Templates>()
  readonly localSignIn: Templates
  readonly zips = new Map<string, Uint8Array>()
  /** Per-feature state the page modules keep (the Go UI struct's fields). */
  readonly state = new Map<string, unknown>()

  constructor(readonly d: Deps) {
    this.localSignIn = new Templates([source("localsignin.html")], templateFuncs)
  }

  /** Parse each page with its own layout and parts only when it is used. */
  page(name: string): Templates | undefined {
    const cached = this.pages.get(name)
    if (cached !== undefined) return cached
    if (!PAGES.some((page) => page === name)) return undefined
    const templates = new Templates(
      [source("layout.html"), source("parts.html"), source(name + ".html")],
      templateFuncs
    )
    this.pages.set(name, templates)
    return templates
  }

  get rootDir(): string {
    return this.d.rootDir ?? ""
  }

  /** Some state of the UI's, made on first use. */
  keep<A>(key: string, make: () => A): A {
    if (!this.state.has(key)) this.state.set(key, make())
    return this.state.get(key) as A
  }

  /** The signed-in identity of a request; every permission under --no-auth; anonymous otherwise. */
  principal(r: Req): Effect.Effect<Auth.Principal> {
    if (this.d.noAuth === true) {
      return Effect.succeed({ kind: "browser-session", id: "no-auth", name: "", permissions: [...Auth.PERMISSIONS] })
    }
    const resolve = this.d.principal
    if (resolve === undefined) return Effect.succeed(Auth.ANONYMOUS)
    return Effect.map(resolve(r.auth), (p) => p ?? Auth.ANONYMOUS)
  }

  /** Who the page acts as (Go's caller): the principal `need` let in. */
  caller(r: Req): Auth.Principal {
    return r.principal ?? Auth.ANONYMOUS
  }

  /** need requires a permission (see web.go). */
  need(permission: string, next: Handler): Handler {
    return (u, r, w) =>
      Effect.gen(function* () {
        const p = yield* u.principal(r)
        if (!Auth.authenticated(p)) {
          if (yield* lookupFailed) {
            w.headers.set("Retry-After", "5")
            if (r.header("HX-Request") === "true") {
              w.writeHeader(503)
              return
            }
            u.renderLocalSignIn(w, 503, { Mode: "busy" })
            return
          }
          if (u.d.signInEnabled !== true) {
            u.loginHelpInto(w, r, 401)
            return
          }
          if (r.header("HX-Request") === "true") {
            w.headers.set("HX-Redirect", "/app/login")
            w.writeHeader(401)
            return
          }
          redirect(w, r, "/app/login", 303)
          return
        }
        if (p.permissions.length === 0) {
          yield* u.noAccess(r, w, p)
          return
        }
        if (!Auth.can(p, permission)) {
          w.writeHeader(403)
          yield* u.render(r, w, "forbidden", { Permission: permission })
          return
        }
        r.principal = p
        yield* next(u, r, w)
      })
  }

  /** mutating guards a state-changing form post: same origin, the UI header, the CSRF token. */
  mutating(permission: string, next: Handler): Handler {
    return this.need(permission, (u, r, w) =>
      Effect.gen(function* () {
        if (!sameOriginUI(r) || !u.csrfValid(r)) {
          httpError(w, "Forbidden", 403)
          return
        }
        if (!(yield* r.parseForm(64 << 10))) {
          httpError(w, "Bad request", 400)
          return
        }
        yield* next(u, r, w)
      })
    )
  }

  /** uploading is mutating for multipart forms: the same checks, a larger limit, no form parsing. */
  uploading(permission: string, limit: number, next: Handler): Handler {
    return this.need(permission, (u, r, w) =>
      Effect.gen(function* () {
        if (!sameOriginUI(r) || !u.csrfValid(r)) {
          httpError(w, "Forbidden", 403)
          return
        }
        r.bodyLimit = limit
        yield* next(u, r, w)
      })
    )
  }

  /** render draws a page, or the fragment htmx targets. */
  render(r: Req, w: Res, page: string, data: Data): Effect.Effect<void> {
    const self = this
    return Effect.gen(function* () {
      const t = self.page(page)
      let name = "layout"
      if (r.header("HX-Request") === "true" && r.header("HX-Boosted") !== "true") {
        const frag = r.header("HX-Target")
        if (frag !== "" && t?.lookup(frag) === true) name = frag
      }
      if (r.principal !== undefined) {
        data.Principal = principalView(r.principal)
        data.PersonKey = F.personKey(r.principal)
      }
      data.Page = page
      if (name === "layout" && data.Principal !== undefined && page !== "running" && page !== "noaccess") {
        const strip = yield* self.memoryStrip(r)
        if (strip !== undefined) data.Strip = strip
      }
      data.CSRF = self.csrfToken(r, w)
      data.LogoutURL = self.d.logoutURL ?? ""
      data.NoAuth = self.d.noAuth === true
      w.headers.set("Content-Type", "text/html; charset=utf-8")
      w.headers.set("Vary", "HX-Request, HX-Target")
      self.execute(w, t, page, name, data)
    })
  }

  /** fragment draws one named template of a page, as htmx swaps it. */
  fragment(r: Req, w: Res, page: string, name: string, data: unknown): Effect.Effect<void> {
    w.headers.set("Content-Type", "text/html; charset=utf-8")
    w.headers.set("Cache-Control", "no-store")
    this.execute(w, this.page(page), page, name, data)
    void r
    return Effect.void
  }

  /** execute runs a template whole: a failure sends a 500 with none of the page, logged. */
  execute(w: Res, t: Templates | undefined, page: string, name: string, data: unknown): void {
    const res = t === undefined ? { ok: false as const, error: "no such page" } : t.execute(name, data)
    if (!res.ok) {
      this.log("error", "A page failed to render.", { page, template: name, error: res.error })
      httpError(w, "render failed", 500)
      return
    }
    w.write(res.out)
  }

  log(level: "info" | "warn" | "error", message: string, attrs: Record<string, unknown>): void {
    if (this.d.log !== undefined) this.d.log(level, message, attrs)
    else if (level === "error") console.error(message, attrs)
  }

  // ---- calls into the API

  call(r: Req, method: string, path: string, ctype: string, body: Uint8Array | undefined): Effect.Effect<APIResult> {
    const call = this.d.call
    if (call === undefined) return Effect.succeed({ status: 503, body: new Uint8Array() })
    return call(r.principal, method, path, ctype, body)
  }

  /**
   * apiCall runs an API request and decodes a success; it fails with the API's message. `decode`
   * is Go's json.Unmarshal into the caller's struct: undefined means the body didn't fit it.
   */
  apiCall<A>(
    r: Req,
    method: string,
    path: string,
    body: unknown,
    decode?: (v: unknown) => A | undefined
  ): Effect.Effect<{ readonly msg: string; readonly value: A | undefined }> {
    const self = this
    return Effect.gen(function* () {
      const b = body === undefined ? undefined : new TextEncoder().encode(goJSON(body))
      const res = yield* self.call(r, method, path, body === undefined ? "" : "application/json", b)
      if (res.status < 200 || res.status >= 300) {
        const msg = apiError(res)
        return { msg: msg !== "" ? msg : `Request failed (${res.status}). Try again.`, value: undefined }
      }
      if (decode === undefined) return { msg: "", value: undefined }
      const parsed = parseJSON(res.body)
      const value = parsed.ok ? decode(parsed.value) : undefined
      if (value === undefined) return { msg: "The gateway returned an unexpected response.", value: undefined }
      return { msg: "", value }
    })
  }

  // ---- CSRF

  csrfSecret(): Uint8Array {
    const root = this.rootDir
    const have = csrfKeys.get(root)
    if (have !== undefined) return have
    let key: Uint8Array | undefined
    if (root !== "") {
      const path = join(root, "runtime", "ui-csrf.key")
      try {
        const b = readFileSync(path)
        if (b.length === 32) key = new Uint8Array(b)
      } catch {
        key = undefined
      }
      if (key === undefined) {
        const b = new Uint8Array(randomBytes(32))
        try {
          mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
          writeFileSync(path, b, { mode: 0o600 })
          chmodSync(path, 0o600)
          key = b
        } catch {
          key = undefined
        }
      }
    }
    if (key === undefined) key = new Uint8Array(randomBytes(32))
    csrfKeys.set(root, key)
    return key
  }

  csrfFor(session: string): string {
    return createHmac("sha256", this.csrfSecret()).update(session).digest("hex")
  }

  /** csrfToken returns the page's token, starting a session cookie if needed. */
  csrfToken(r: Req, w: Res): string {
    const c = r.cookie(CSRF_COOKIE)
    if (c !== undefined && c.length >= 32) return this.csrfFor(c)
    const session = randomBytes(32).toString("base64url")
    const secure = r.tls || r.header("X-Forwarded-Proto") === "https"
    w.headers.append(
      "Set-Cookie",
      `${CSRF_COOKIE}=${session}; Path=/app; HttpOnly; ${secure ? "Secure; " : ""}SameSite=Strict`
    )
    r.added.set(CSRF_COOKIE, session)
    return this.csrfFor(session)
  }

  /** csrfValid reports a request carrying its session's token. */
  csrfValid(r: Req): boolean {
    const c = r.cookie(CSRF_COOKIE)
    if (c === undefined || c.length < 32) return false
    const a = Buffer.from(r.header(CSRF_HEADER))
    const b = Buffer.from(this.csrfFor(c))
    return a.length === b.length && timingSafeEqual(a, b)
  }

  // ---- assets

  asset(r: Req, w: Res): Effect.Effect<void> {
    const name = cleanAssetName(r.pathValue("name"))
    const b0 = staticFile(name)
    if (b0 === undefined || name.startsWith("..")) {
      notFound(w)
      return Effect.void
    }
    let b = b0
    const ext = name.slice(name.lastIndexOf("."))
    const types: Record<string, string> = {
      ".css": "text/css; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".svg": "image/svg+xml",
      ".png": "image/png",
      ".woff2": "font/woff2",
      ".webmanifest": "application/manifest+json"
    }
    const type = name.includes(".") ? (types[ext] ?? "application/octet-stream") : "application/octet-stream"
    w.headers.set("Content-Type", type)
    if (r.queryGet("v") === versionOf(name) || name.startsWith("fonts/")) {
      w.headers.set("Cache-Control", "public, max-age=31536000, immutable")
    } else w.headers.set("Cache-Control", "no-cache")
    if (type.startsWith("text/") || type === "image/svg+xml") {
      w.headers.set("Vary", "Accept-Encoding")
      if (r.header("Accept-Encoding").includes("gzip")) {
        w.headers.set("Content-Encoding", "gzip")
        b = this.zipped(name, b)
      }
    }
    w.write(b)
    return Effect.void
  }

  zipped(name: string, b: Uint8Array): Uint8Array {
    const have = this.zips.get(name)
    if (have !== undefined) return have
    const z = new Uint8Array(gzipSync(b, { level: 9 }))
    this.zips.set(name, z)
    return z
  }

  // ---- local sign-in pages

  renderLocalSignIn(w: Res, status: number, d: LocalSignIn): void {
    const sum = createHash("sha256").update(LOCAL_REDEEM_SCRIPT).digest("base64")
    w.headers.set(
      "Content-Security-Policy",
      `default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; script-src 'sha256-${sum}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`
    )
    w.headers.set("Cache-Control", "no-store")
    w.headers.set("Content-Type", "text/html; charset=utf-8")
    w.headers.set("Referrer-Policy", "same-origin")
    w.headers.set("X-Content-Type-Options", "nosniff")
    const data = { Origin: "", Provider: false, Local: false, Action: "", Script: JS(""), ...d }
    const res = this.localSignIn.execute("localsignin.html", data)
    if (!res.ok) {
      httpError(w, "Sign-in page failed.", 500)
      return
    }
    w.writeHeader(status)
    w.write(res.out)
  }

  loginHelpInto(w: Res, r: Req, status: number): void {
    this.renderLocalSignIn(w, status, { Mode: "help", Local: localRequest(r.auth) })
  }

  private signInPage(status: number, d: LocalSignIn): Response {
    const w = new Res()
    this.renderLocalSignIn(w, status, d)
    return w.toResponse()
  }

  /** LoginHelp says how to sign in when no identity provider is configured. */
  loginHelp(r: AuthRequest, status: number): Response {
    return this.signInPage(status, { Mode: "help", Local: localRequest(r) })
  }
  /** LoginOnce posts the token in the URL fragment. */
  loginOnce(_r: AuthRequest): Response {
    return this.signInPage(200, {
      Mode: "redeem",
      Local: true,
      Action: LOCAL_ONCE_PATH,
      Script: JS(LOCAL_REDEEM_SCRIPT)
    })
  }
  /** LoginExpired answers a wrong, used or expired link, all alike. */
  loginExpired(r: AuthRequest, status: number): Response {
    return this.signInPage(status, { Mode: "expired", Local: localRequest(r) })
  }
  /** LoginTooMany answers after too many failed tries. */
  loginTooMany(_r: AuthRequest): Response {
    return this.signInPage(429, { Mode: "too-many", Local: true })
  }
  /** LoginWrongAddress says where sign-in lives, for a request to another host name. */
  loginWrongAddress(_r: AuthRequest, origin: string): Response {
    return this.signInPage(403, { Mode: "wrong-address", Origin: origin })
  }
  /** LoginBusy: who someone is couldn't be read. */
  loginBusy(_r: AuthRequest): Response {
    return this.signInPage(503, { Mode: "busy" })
  }
  /** LoginUnavailable: a way in this gateway doesn't offer. */
  loginUnavailable(_r: AuthRequest, status: number): Response {
    return this.signInPage(status, { Mode: "unavailable" })
  }

  // ---- shared pages

  /** noAccess is the page for someone signed in with no permissions. */
  noAccess(r: Req, w: Res, p: Auth.Principal): Effect.Effect<void> {
    w.writeHeader(403)
    r.principal = p
    return this.render(r, w, "noaccess", {})
  }

  // ---- the memory strip (gauge.go)

  /** readHost asks the gateway what this computer is doing. */
  readHost(r: Req): Effect.Effect<HostReading | undefined> {
    return Effect.map(this.apiCall(r, "GET", "/_localbase/host", undefined, decodeHost), (res) =>
      res.msg === "" ? res.value : undefined
    )
  }

  /** hostName: the owner's name for this computer, else the machine's own. */
  hostName(h: HostReading | undefined): string {
    if (
      (process.env.LOCALBASE_COMPUTER_NAME ?? "").trim() === "" &&
      h !== undefined &&
      h.name !== undefined &&
      h.name !== ""
    ) {
      return h.name
    }
    return F.computerName()
  }

  /** memoryView is what the strip and Running share. */
  memoryView(h: HostReading): Data {
    const m = h.memory
    const known = m.total !== undefined && m.available !== undefined
    let capacity = 0
    let available = -1
    let other = -1
    let models = m.localBase.bytes
    let free = "Memory reading unavailable"
    if (m.total !== undefined && m.available !== undefined) {
      capacity = m.total
      ;[models, other, available] = F.memoryRows(capacity, m.available, m.localBase.bytes)
      free = `${sprintf("%.0f", [available / F.GIB])} GiB free`
    }
    const pressure = m.pressure ?? ""
    const st = this.d.llm?.snapshot()
    const [word, state] = F.stripWord(st?.state ?? "", pressure, m.settling, h.activity.busy)
    const name = this.hostName(h)
    let places = "[0 0]"
    if (capacity > 0) {
      places = `[${Math.trunc((other * F.GAUGE_SEGMENT_COUNT) / capacity)} ${Math.trunc(
        (models * F.GAUGE_SEGMENT_COUNT) / capacity
      )}]`
    }
    const key = F.fnv32a(`${word}|${free}|${name}|${places}`).toString(16)
    return {
      Host: name,
      Word: word,
      State: state,
      Free: free,
      Known: known,
      Key: key,
      Capacity: capacity,
      Available: available,
      Other: other,
      Models: models,
      Source: F.SOURCE_WORDS[m.localBase.source] ?? "",
      Advice: F.stripAdvice(pressure, m.settling)
    }
  }

  /** memoryStrip is the host-and-memory strip; undefined for someone who can't read it. */
  memoryStrip(r: Req): Effect.Effect<Data | undefined> {
    return Effect.map(this.readHost(r), (h) => (h === undefined ? undefined : this.memoryView(h)))
  }
}

/** The fields the local sign-in template gets. */
export interface LocalSignIn {
  readonly Mode: string
  readonly Origin?: string
  readonly Provider?: boolean
  readonly Local?: boolean
  readonly Action?: string
  readonly Script?: ReturnType<typeof JS>
}

const cleanAssetName = (name: string): string => {
  const parts: Array<string> = []
  for (const p of name.split("/")) {
    if (p === "" || p === ".") continue
    if (p === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop()
      else parts.push("..")
    } else parts.push(p)
  }
  return parts.length === 0 ? "." : parts.join("/")
}

/** sameOriginUI accepts only htmx requests from this origin with the UI header. */
export const sameOriginUI = (r: Req): boolean => {
  const site = r.header("Sec-Fetch-Site")
  const origin = r.header("Origin")
  let sameOrigin = origin === ""
  if (origin !== "") {
    try {
      sameOrigin = new URL(origin).host === r.host
    } catch {
      sameOrigin = false
    }
  }
  return (
    r.header("X-Localbase-Ui") === "1" &&
    r.header("HX-Request") === "true" &&
    sameOrigin &&
    (site === "" || site === "same-origin")
  )
}

export const unloadingMessage = "This model is being unloaded. Try again in a moment."

/** apiError is the message of an API error envelope ("" if none). */
export const apiError = (a: APIResult): string => {
  const p = parseJSON(a.body)
  const err = p.ok ? objectField(objectField(p.value, "error"), undefined) : undefined
  if (err !== undefined) {
    if (err.code === "model_unloading") return unloadingMessage
    if (typeof err.message === "string" && err.message !== "") return err.message
  }
  if (a.status >= 400) return statusTextOf(a.status)
  return ""
}

/** A JSON value, or why it isn't one. */
export const parseJSON = (b: Uint8Array | string): { ok: true; value: unknown } | { ok: false } => {
  try {
    return { ok: true, value: JSON.parse(typeof b === "string" ? b : new TextDecoder().decode(b)) }
  } catch {
    return { ok: false }
  }
}

/** An object member that is itself an object (Go's json into a struct field), or undefined. */
export const objectField = (v: unknown, name: string | undefined): Record<string, unknown> | undefined => {
  const o =
    name === undefined ? v : typeof v === "object" && v !== null ? (v as Record<string, unknown>)[name] : undefined
  return typeof o === "object" && o !== null && !Array.isArray(o) ? (o as Record<string, unknown>) : undefined
}

/** Go's json.Marshal of a request body (HTML-escaped). */
export const goJSON = (v: unknown): string =>
  JSON.stringify(v).replace(/[<>&\u2028\u2029]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))

// ---- GET /_localbase/host

export interface HostActivity {
  readonly inFlight: number
  readonly queued: number
}

/** The parts of GET /_localbase/host the UI reads (hostReading). */
export interface HostReading {
  readonly name: string | undefined
  readonly memory: {
    readonly total: number | undefined
    readonly available: number | undefined
    readonly pressure: string | undefined
    readonly settling: boolean
    readonly other: number | undefined
    readonly localBase: {
      readonly bytes: number
      readonly source: string
      readonly runtimes: ReadonlyArray<{
        readonly runtime: string
        readonly modelId: string | undefined
        readonly bytes: number
        readonly source: string
      }>
    }
  }
  readonly activity: {
    readonly busy: boolean
    readonly runsActive: number
    readonly byRuntime: Readonly<Record<string, HostActivity>>
  }
}

export const EMPTY_HOST: HostReading = {
  name: undefined,
  memory: {
    total: undefined,
    available: undefined,
    pressure: undefined,
    settling: false,
    other: undefined,
    localBase: { bytes: 0, source: "", runtimes: [] }
  },
  activity: { busy: false, runsActive: 0, byRuntime: {} }
}

const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined)
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)
const figure = (v: unknown): number | undefined => num(objectField(v, undefined)?.bytes)

/** Reads a host reading as Go's json.Unmarshal into hostReading does (fields it knows, by name). */
export const decodeHost = (v: unknown): HostReading | undefined => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined
  const host = objectField(v, "host") ?? {}
  const mem = objectField(host, "memory") ?? {}
  const lb = objectField(mem, "localBase") ?? {}
  const act = objectField(host, "activity") ?? {}
  const runtimes = Array.isArray(lb.runtimes) ? lb.runtimes : []
  const activity = (name: string): HostActivity => {
    const a = objectField(act, name) ?? {}
    return { inFlight: num(a.inFlight) ?? 0, queued: num(a.queued) ?? 0 }
  }
  return {
    name: str(host.name),
    memory: {
      total: figure(mem.total),
      available: figure(mem.available),
      pressure: str(mem.pressure),
      settling: mem.settling === true,
      other: figure(mem.other),
      localBase: {
        bytes: num(lb.bytes) ?? 0,
        source: str(lb.source) ?? "",
        runtimes: runtimes.map((x: unknown) => {
          const o = objectField(x, undefined) ?? {}
          return {
            runtime: str(o.runtime) ?? "",
            modelId: str(o.modelId),
            bytes: num(o.bytes) ?? 0,
            source: str(o.source) ?? ""
          }
        })
      }
    },
    activity: {
      busy: act.busy === true,
      runsActive: num(objectField(act, "runs")?.active) ?? 0,
      byRuntime: {
        llm: activity("llm"),
        stt: activity("stt"),
        tts: activity("tts"),
        image: activity("image"),
        video: activity("video")
      }
    }
  }
}

/** busyWith says what "Busy" means right now. */
export const busyWith = (h: HostReading): string => {
  const doing: Array<string> = []
  for (const rt of ["llm", "image", "video", "tts", "stt"]) {
    const a = h.activity.byRuntime[rt]
    if (a !== undefined && a.inFlight + a.queued > 0) doing.push(F.RUNTIME_TASKS[rt] ?? "")
  }
  if (doing.length > 0) return "Working on: " + doing.join(", ") + "."
  if (h.activity.runsActive > 0) return "Finishing work you started earlier."
  return ""
}

export { CSP }
