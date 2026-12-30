// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What every page shares: what the UI depends on, who a request is, the guards each route runs,
 * rendering and calls into the API. ui.ts holds the routes; the other modules hold the pages.
 */
import { createHash } from "node:crypto"
import { Effect, Result } from "effect"
import * as Auth from "../auth/auth.ts"
import { LOCAL_ONCE_PATH, LOCAL_REDEEM_SCRIPT, localRequest } from "../auth/local.ts"
import { lookupFailed } from "../auth/lookup.ts"
import type { AuthRequest } from "../auth/web.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { CAPABILITY_LABELS } from "../catalog/annotations.ts"
import type { Library } from "../library/library.ts"
import type { Controller } from "../memory/controller.ts"
import type { ChatSettings } from "../memory/machine.ts"
import type { GPUMemory } from "../memory/specs.ts"
import type { DefaultChoice } from "../runtime/llm.ts"
import type { Snapshot } from "../runtime/supervisor.ts"
import type { LLMPlan } from "../runtime/plan.ts"
import type { Config } from "../store/config.ts"
import type { Store } from "../store/store.ts"
import type { Voice } from "../voices/voices.ts"
import { apiFailure, ApiError, type APIResult } from "./api.ts"
import { assetURL, scriptsVersion, TEMPLATE_FILES, themeColor } from "./assets.ts"
import { Csrf, sameOriginUI } from "./csrf.ts"
import * as F from "./funcs.ts"
import { roomWords } from "./room.ts"
import { decodeHost, type HostReading, memoryView } from "./host.ts"
import { Req, Res, httpError, redirect } from "./http.ts"
import { encodeJSON, parseJSON } from "./json.ts"
import { Templates, TrustedScript, type TemplateFunc } from "./template/templates.ts"

/** What the UI reads of the LLM runtime. */
export interface LLMView {
  config(): Config
  /** How chat models launch, where that differs from the configuration. */
  chatSettings?(): ChatSettings
  defaultModel(decision: boolean): Effect.Effect<DefaultChoice>
  running(): { readonly modelId: string; readonly plan: LLMPlan | undefined; readonly active: number }
  snapshot(): Snapshot
  plan?(modelId: string): Effect.Effect<LLMPlan, unknown>
}

/** What the UI needs from the gateway. */
export interface Deps {
  readonly store?: Store | undefined
  readonly catalog?: Catalog | undefined
  readonly llm?: LLMView | undefined
  readonly memory?: Controller | undefined
  /** The GPU models are placed on, when it has memory of its own that can be read. */
  readonly gpu?: Effect.Effect<Pick<GPUMemory, "freeBytes" | "totalBytes"> | undefined> | undefined
  readonly noAuth?: boolean | undefined
  readonly rootDir?: string | undefined
  /** The signed-in browser identity of a request (undefined when none). */
  readonly principal?: ((r: AuthRequest) => Effect.Effect<Auth.Principal | undefined>) | undefined
  /** Browser access is configured. */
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
  /** LOCALBASE_COMPUTER_NAME, which wins over the saved name. */
  readonly computerName?: string | undefined
  /** Where the gateway listens, for Connect's address. */
  readonly listenAddr?: (() => string) | undefined
  /** Receives audit events and what an import warns of. */
  readonly log?:
    ((level: "info" | "warn" | "error", message: string, attrs: Record<string, unknown>) => void) | undefined
}

/** The signed-in person as the layout reads them. */
const principalView = (p: Auth.Principal) => ({ Name: p.name, Can: (perm: string) => Auth.can(p, perm) })
export type PrincipalView = ReturnType<typeof principalView>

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
  "usage",
  "tools"
] as const

export const STUDIO_NAMES: Readonly<Record<string, string>> = {
  image: "Image",
  video: "Video",
  speech: "Speech",
  transcribe: "Transcribe",
  decisions: "Decisions",
  search: "Search"
}

/** Which scripts the page that sent a request runs. */
const SCRIPTS_HEADER = "X-Localbase-Scripts"

const templateFuncs: Record<string, TemplateFunc> = {
  aboutGib: F.aboutGib,
  asset: assetURL,
  room: roomWords,
  scriptsVersion,
  canAddTools: (p: PrincipalView | undefined) => p !== undefined && p.Can("tools:manage"),
  canAdmin: (p: PrincipalView | undefined) => p !== undefined && (p.Can("access:read") || p.Can("keys:read")),
  capability: (id: string) => CAPABILITY_LABELS[id] ?? id,
  dict: (...pairs: Array<unknown>) =>
    Object.fromEntries(Array.from({ length: pairs.length >> 1 }, (_, i) => [String(pairs[2 * i]), pairs[2 * i + 1]])),
  firstWords: F.firstWords,
  gaugeSegments: F.gaugeSegments,
  gb: F.gb,
  gib: F.gibText,
  initial: F.initial,
  list: (...v: Array<unknown>) => v,
  lower: (s: string) => s.toLowerCase(),
  /** No backend runs the model yet, so the choice shouldn't be folded away. */
  needsBackend: (b: { readonly BackendID: string; readonly Unavailable: boolean } | undefined) =>
    b !== undefined && (b.BackendID === "" || b.Unavailable),
  num: F.num,
  pct: F.pct,
  seconds: (ms: number) => ms / 1000,
  section: F.section,
  size: F.sizeText,
  studioName: (tool: string) => STUDIO_NAMES[tool] ?? "",
  taskName: (task: string) => TASK_NAMES[task] ?? task,
  themeColor,
  upper: (s: string) => s.toUpperCase(),
  uses: F.usesText
}

/** What an imported model can do, in words. */
export const TASK_NAMES: Readonly<Record<string, string>> = {
  chat: "Chat",
  embeddings: "Embeddings",
  decision: "Decisions",
  image: "Images",
  video: "Video",
  speech: "Speech",
  transcription: "Transcription"
}

const templates = (...names: Array<string>): Templates =>
  new Templates(
    names.map((name) => ({ name, text: TEMPLATE_FILES[name] ?? "" })),
    templateFuncs
  )

export type Handler = (u: UI, r: Req, w: Res) => Effect.Effect<void>

export const CSP =
  "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"

/** A page's data, by the names its templates read. */
export type Data = Record<string, unknown>

/** The fields the local sign-in template gets. */
interface LocalSignIn {
  readonly Mode: string
  readonly Origin?: string
  readonly Provider?: boolean
  readonly Local?: boolean
  readonly Action?: string
  readonly Script?: TrustedScript
}

const FORM_LIMIT = 64 << 10

export class UI {
  readonly pages = new Map<string, Templates>()
  readonly csrf: Csrf
  private readonly localSignIn = templates("localsignin.html")
  private readonly state = new Map<string, unknown>()

  constructor(readonly d: Deps) {
    this.csrf = new Csrf(this.rootDir)
  }

  /** A page with the layout and parts, parsed when first used. */
  page(name: string): Templates | undefined {
    const cached = this.pages.get(name)
    if (cached !== undefined) return cached
    if (!PAGES.some((page) => page === name)) return undefined
    const made = templates("layout.html", "parts.html", name + ".html")
    this.pages.set(name, made)
    return made
  }

  get rootDir(): string {
    return this.d.rootDir ?? ""
  }

  /** State a page module keeps for this UI, made on first use. */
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

  /** Who the page acts as: the principal {@link need} let in. */
  caller(r: Req): Auth.Principal {
    return r.principal ?? Auth.ANONYMOUS
  }

  // ---- guards

  /** Lets in only someone who holds the permission. */
  need(permission: string, next: Handler): Handler {
    return (u, r, w) =>
      Effect.gen(function* () {
        const p = yield* u.principal(r)
        if (!Auth.authenticated(p)) return yield* u.askToSignIn(r, w)
        if (p.permissions.length === 0) return yield* u.noAccess(r, w, p)
        r.principal = p
        if (!Auth.can(p, permission)) {
          return yield* u.refuse(r, w, 403, "forbidden", { Permission: permission })
        }
        yield* next(u, r, w)
      })
  }

  private askToSignIn(r: Req, w: Res): Effect.Effect<void> {
    const self = this
    return Effect.gen(function* () {
      const htmx = r.header("HX-Request") === "true"
      if (yield* lookupFailed) {
        w.headers.set("Retry-After", "5")
        if (htmx) w.writeHeader(503)
        else self.renderLocalSignIn(w, 503, { Mode: "busy" })
        return
      }
      if (self.d.signInEnabled !== true) {
        self.renderLocalSignIn(w, 401, { Mode: "help", Local: localRequest(r.auth) })
      } else if (htmx) {
        w.headers.set("HX-Redirect", "/app/login")
        w.writeHeader(401)
      } else redirect(w, "/app/login", 303)
    })
  }

  /** Guards a state change: the permission, then same origin, the UI header and the CSRF token. */
  private changing(permission: string, next: Handler): Handler {
    return this.need(permission, (u, r, w) => {
      if (sameOriginUI(r) && u.csrf.valid(r)) return next(u, r, w)
      httpError(w, "Forbidden", 403)
      return Effect.void
    })
  }

  /** A state-changing form post, with its form parsed. */
  mutating(permission: string, next: Handler): Handler {
    return this.changing(permission, (u, r, w) =>
      Effect.flatMap(r.parseForm(FORM_LIMIT), (ok) => {
        if (ok) return next(u, r, w)
        httpError(w, "Bad request", 400)
        return Effect.void
      })
    )
  }

  /** A state-changing multipart post: the handler reads the form under a larger limit. */
  uploading(permission: string, limit: number, next: Handler): Handler {
    return this.changing(permission, (u, r, w) => {
      r.bodyLimit = limit
      return next(u, r, w)
    })
  }

  // ---- rendering

  /**
   * Draws a page, or one fragment of it: `fragment` when the handler names one, else the one htmx
   * targets.
   */
  render(r: Req, w: Res, page: string, data: Data, fragment?: string): Effect.Effect<void> {
    return this.draw(r, w, 200, page, data, fragment)
  }

  /** Draws a page that says why the request was turned away. */
  refuse(r: Req, w: Res, status: number, page: string, data: Data): Effect.Effect<void> {
    return this.draw(r, w, status, page, data)
  }

  private draw(r: Req, w: Res, status: number, page: string, data: Data, fragment?: string): Effect.Effect<void> {
    const self = this
    // A followed link swaps the page but keeps the scripts already running. A tab left open over an
    // update loads the whole page instead, or both versions would answer each click.
    if (r.method === "GET" && r.header("HX-Boosted") === "true" && r.header(SCRIPTS_HEADER) !== scriptsVersion()) {
      return Effect.sync(() => {
        w.headers.set("HX-Redirect", r.rawQuery === "" ? r.rawPath : `${r.rawPath}?${r.rawQuery}`)
        w.writeHeader(204)
      })
    }
    return Effect.gen(function* () {
      const t = self.page(page)
      const targeted = r.header("HX-Request") === "true" && r.header("HX-Boosted") !== "true"
      const wanted = fragment ?? (targeted ? r.header("HX-Target") : "")
      const name = wanted !== "" && t?.has(wanted) === true ? wanted : "layout"
      if (r.principal !== undefined) {
        data.Principal = principalView(r.principal)
        data.PersonKey = F.personKey(r.principal)
      }
      data.Page = page
      if (name === "layout" && data.Principal !== undefined && page !== "running" && page !== "noaccess") {
        const strip = yield* self.memoryStrip(r)
        if (strip !== undefined) data.Strip = strip
      }
      data.CSRF = self.csrf.token(r, w)
      data.LogoutURL = self.d.logoutURL ?? ""
      data.NoAuth = self.d.noAuth === true
      w.headers.set("Content-Type", "text/html; charset=utf-8")
      w.headers.set("Vary", "HX-Request, HX-Target")
      self.execute(w, status, t, page, name, data)
    })
  }

  /** Draws one named template of a page, as htmx swaps it. */
  fragment(w: Res, page: string, name: string, data: unknown): Effect.Effect<void> {
    return Effect.sync(() => {
      w.headers.set("Content-Type", "text/html; charset=utf-8")
      this.execute(w, 200, this.page(page), page, name, data)
    })
  }

  /** Runs a template whole: a failure sends a 500 with none of the page, and is logged. */
  private execute(w: Res, status: number, t: Templates | undefined, page: string, name: string, data: unknown): void {
    const res = t === undefined ? Result.fail({ message: "no such page" }) : t.render(name, data)
    if (Result.isFailure(res)) {
      this.log("error", "A page failed to render.", { page, template: name, error: res.failure.message })
      httpError(w, "render failed", 500)
      return
    }
    w.writeHeader(status)
    w.write(res.success)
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
   * A JSON API request: fails with the API's error, or when `decode` says the answer doesn't have
   * the shape it expects.
   */
  api<A = void>(
    r: Req,
    method: string,
    path: string,
    body?: unknown,
    decode?: (v: unknown) => A | undefined
  ): Effect.Effect<A, ApiError> {
    const ctype = body === undefined ? "" : "application/json"
    const sent = body === undefined ? undefined : encodeJSON(body)
    return Effect.flatMap(this.call(r, method, path, ctype, sent), (res) => {
      if (res.status < 200 || res.status >= 300) return Effect.fail(apiFailure(res))
      if (decode === undefined) return Effect.succeed(undefined as A)
      const parsed = parseJSON(res.body)
      const value = parsed === undefined ? undefined : decode(parsed)
      if (value !== undefined) return Effect.succeed(value)
      const message = "The gateway returned an unexpected response."
      return Effect.fail(new ApiError({ status: res.status, code: "", message, detail: {} }))
    })
  }

  // ---- sign-in pages, which the gateway also asks for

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
    const data = { Origin: "", Provider: false, Local: false, Action: "", Script: new TrustedScript(""), ...d }
    const res = this.localSignIn.render("localsignin.html", data)
    if (Result.isFailure(res)) {
      httpError(w, "Sign-in page failed.", 500)
      return
    }
    w.writeHeader(status)
    w.write(res.success)
  }

  private signInPage(status: number, d: LocalSignIn): Response {
    const w = new Res()
    this.renderLocalSignIn(w, status, d)
    return w.toResponse()
  }

  /** How to sign in when no identity provider is configured. */
  loginHelp(r: AuthRequest, status: number): Response {
    return this.signInPage(status, { Mode: "help", Local: localRequest(r) })
  }
  /**
   * Posts the token in the URL fragment. The query keeps the answer's address apart from a link's: a new
   * link opened over a used one would otherwise change only the fragment, and the browser would stay put.
   */
  loginOnce(_r: AuthRequest): Response {
    const script = new TrustedScript(LOCAL_REDEEM_SCRIPT)
    return this.signInPage(200, { Mode: "redeem", Local: true, Action: `${LOCAL_ONCE_PATH}?redeem`, Script: script })
  }
  /** A wrong, used or expired link, all answered alike. */
  loginExpired(r: AuthRequest, status: number): Response {
    return this.signInPage(status, { Mode: "expired", Local: localRequest(r) })
  }
  loginTooMany(_r: AuthRequest): Response {
    return this.signInPage(429, { Mode: "too-many", Local: true })
  }
  /** Says where sign-in lives, for a request to another host name. */
  loginWrongAddress(_r: AuthRequest, origin: string): Response {
    return this.signInPage(403, { Mode: "wrong-address", Origin: origin })
  }
  /** Who someone is couldn't be read. */
  loginBusy(_r: AuthRequest): Response {
    return this.signInPage(503, { Mode: "busy" })
  }
  /** A way in this gateway doesn't offer. */
  loginUnavailable(_r: AuthRequest, status: number): Response {
    return this.signInPage(status, { Mode: "unavailable" })
  }

  // ---- shared pages

  /** The page for someone signed in with no permissions. */
  noAccess(r: Req, w: Res, p: Auth.Principal): Effect.Effect<void> {
    r.principal = p
    return this.refuse(r, w, 403, "noaccess", {})
  }

  // ---- this computer

  /** What this computer is doing; undefined for someone who can't read it. */
  readHost(r: Req): Effect.Effect<HostReading | undefined> {
    return this.api(r, "GET", "/_localbase/host", undefined, decodeHost).pipe(Effect.orElseSucceed(() => undefined))
  }

  memory(h: HostReading) {
    return memoryView(h, this.d.llm?.snapshot().state ?? "", this.d.computerName ?? "")
  }

  /** The host-and-memory strip; undefined for someone who can't read it. */
  memoryStrip(r: Req): Effect.Effect<Data | undefined> {
    return Effect.map(this.readHost(r), (h) => (h === undefined ? undefined : this.memory(h)))
  }
}
