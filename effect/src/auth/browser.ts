// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Browser sign-in (internal/auth/browser.go, login.go, loginstate.go, oidc.go, magic.go,
 * cloudflare.go, csrf.go): Cloudflare Access, or direct OpenID Connect and magic-link providers with a
 * session cookie. Handlers take an {@link AuthRequest} and answer with a web Response.
 */
import { Data, Effect, Fiber, Semaphore } from "effect"
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { Sampler } from "../obs/sampler.ts"
import type { Store } from "../store/handle.ts"
import { marshal } from "../lease/record.ts"
import type { BrowserAccess, Registration } from "./access.ts"
import type { Decision, Identity } from "./decision.ts"
import { resolvePolicy } from "./decision.ts"
import { decodeFields, str } from "./godecode.ts"
import { issuersOf, magicIssuer } from "./issuers.ts"
import { type Fetch, JWKS, readLimited } from "./jwt.ts"
import { validEmail } from "./policy.ts"
import { loadPolicy } from "./policyStore.ts"
import {
  clearCookie,
  cookie,
  deny,
  FORM_CSP,
  formOK,
  httpError,
  noAccessPage,
  pageAt,
  pageOpen,
  readForm,
  redirect,
  secureCookie
} from "./respond.ts"
import { httpsURL } from "./urls.ts"
import {
  consumeMagicLink,
  createSession,
  deleteSession,
  findSession,
  issueMagicLink,
  revokeMagicLink,
  SESSION_COOKIE_MAX_AGE
} from "./users.ts"
import {
  type AuthRequest,
  encodeQuery,
  formatCookie,
  goToLower,
  header,
  htmlEscape,
  parseQuery,
  queryEscape,
  queryGet,
  queryOf
} from "./web.ts"

export const LOGIN_STATE_COOKIE = "__Host-localbase-login-state"
export const SESSION_COOKIE = "__Host-localbase-session"
export const LOGIN_STATE_TTL_MS = 10 * 60_000
const LOGIN_STATE_RANDOM = 24
export const MAX_SPENT_STATES = 4096
export const MAGIC_LINK_WORKERS = 4
export const MAX_IDP_RESPONSE = 64 * 1024
export const OIDC_CALLBACK_PATH = "/oidc/callback"
export const MAGIC_CALLBACK_PATH = "/magic-link/callback"
export const MAGIC_REQUEST_PATH = "/app/login/magic"

export const ALLOWED_ALGS: ReadonlyArray<string> = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA"
]
const ASCII_SUB = /^[\x00-\x7F]{1,255}$/

/** The id of the person behind a sign-in, from what names them at their provider. */
export const browserOwnerId = (...parts: ReadonlyArray<string>): string =>
  "browser:" + createHash("sha256").update(marshal(parts)).digest("hex")

/** base64url(sha256(v)): a PKCE challenge. */
export const s256 = (v: string): string => createHash("sha256").update(v).digest("base64url")

/** What an OpenID provider's discovery document says, as far as this reads it. */
export interface OidcMetadata {
  readonly issuer: string
  readonly authorizationEndpoint: string
  readonly tokenEndpoint: string
  readonly jwksUri: string
  readonly responseTypes: ReadonlyArray<string>
  readonly codeChallengeMethods: ReadonlyArray<string>
  readonly signingAlgs: ReadonlyArray<string>
  readonly tokenAuthMethods: ReadonlyArray<string> | undefined
}

interface OidcRuntime {
  readonly reg: Registration
  readonly lock: Semaphore.Semaphore
  meta: OidcMetadata | undefined
  keys: JWKS | undefined
}

/** What a login state value stands for. */
export interface LoginState {
  readonly registration: string
  readonly verifier: string
  readonly nonce: string
  /** Unix seconds. */
  readonly expires: number
}

/** An identity provider that can't be used: unreachable, incompatible, or answering wrongly. */
export class IdPError extends Data.TaggedError("IdPError")<{ readonly message: string }> {}

const fail = (message: string) => Effect.fail(new IdPError({ message }))

const isHtml = (r: AuthRequest) => header(r.headers, "Accept").includes("text/html")

const REDEEM_SCRIPT = `const token=location.hash.slice(1);history.replaceState(null,"",location.pathname);const input=document.querySelector('input[name="token"]');const button=document.querySelector("button");if(/^[A-Za-z0-9_-]{43}$/.test(token)){input.value=token}else{button.disabled=true}`
export { REDEEM_SCRIPT }

const NOT_ANSWERING = `<h1 class="welcome-title">Sign-in isn’t answering</h1><p class="mt-3 text-muted">LocalBase couldn’t reach the sign-in service. Try again in a moment.</p><a class="btn btn-primary mt-5 w-full" href="/app/login">Try again</a>`
const NOT_HERE = `<h1 class="welcome-title">That way of signing in isn’t here</h1><p class="mt-3 text-muted">The link may be old.</p><a class="btn btn-primary mt-5 w-full" href="/app/login">Sign in</a>`
const CHECK_EMAIL = `<h1 class="welcome-title">Check your email</h1><p class="mt-3 text-muted">If that address can sign in, a link is on its way. It works once, for 15 minutes, and asking again before then doesn’t send another.</p>`
const CHOICE_CSP =
  "default-src 'none'; style-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

/** The default fetch for identity providers: no redirects, 5 s. */
const idpFetch: Fetch = (input, init) =>
  globalThis.fetch(input, { ...init, redirect: "error", signal: init?.signal ?? AbortSignal.timeout(5000) })

/** Why a magic link wasn't delivered: Go's error, its message all that's read (DeliveryError, …). */
export interface DeliverFailure {
  readonly message: string
}

/** Sends a magic link: to, and the link. */
export type Deliver = (to: string, link: string) => Effect.Effect<void, DeliverFailure>

/**
 * Browser access for one configuration. config undefined: browser access off. The login state key is
 * this process's, so a restart ends sign-ins in progress, as it does in Go.
 */
export class Browser {
  /** What a sign-in page links ("" for the default). */
  stylesheet = ""
  readonly cfJWKS: JWKS | undefined
  readonly oidc = new Map<string, OidcRuntime>()
  private readonly stateKey = randomBytes(32)
  private readonly spent = new Map<string, number>()
  private readonly magicWork = new Set<Fiber.Fiber<void>>()
  private magicDropped = 0
  private magicFailed = 0
  failedLog = new Sampler(60_000, 20)

  constructor(
    readonly store: Store,
    readonly root: string,
    readonly config: BrowserAccess | undefined,
    /** Every request to an identity provider or key endpoint goes through it. */
    readonly fetch: Fetch = idpFetch
  ) {
    this.cfJWKS =
      config?.provider.kind === "cloudflare-access"
        ? new JWKS("https://" + config.provider.teamDomain + "/cdn-cgi/access/certs", fetch)
        : undefined
    for (const r of config?.provider.registrations ?? [])
      if (r.kind === "oidc")
        this.oidc.set(r.id, { reg: r, lock: Semaphore.makeUnsafe(1), meta: undefined, keys: undefined })
  }

  enabled(): this is { readonly config: BrowserAccess } {
    return this.config !== undefined
  }

  direct(): this is { readonly config: BrowserAccess } {
    return this.config?.provider.kind === "direct"
  }

  private sessionIssuers(): Set<string> {
    const out = new Set<string>()
    const cfg = this.config
    if (cfg === undefined) return out
    for (const r of cfg.provider.registrations) {
      if (r.kind === "oidc") out.add(r.issuer)
      else if (r.kind === "magic-link") out.add(magicIssuer(cfg.origin))
    }
    return out
  }

  private page(status: number, body: string, csp: string, referrer: string, ...set: Parameters<typeof pageAt>[5][]) {
    return pageAt(this.stylesheet, status, body, csp, referrer, ...set)
  }

  // --- who is signed in ---------------------------------------------------------------

  /** The identity a request is signed in as, and its owner id; a failure reading the session is absence. */
  authenticate(r: AuthRequest) {
    return Effect.map(Effect.result(this.authenticateChecked(r)), (res) =>
      res._tag === "Success" ? res.success : { identity: undefined, owner: "" }
    )
  }

  /** authenticate, but a session that couldn't be read is a failure, not a signed-out request. */
  authenticateChecked(r: AuthRequest) {
    const self = this
    return Effect.gen(function* () {
      const none = { identity: undefined as Identity | undefined, owner: "" }
      if (self.config === undefined) return none
      if (self.config.provider.kind === "cloudflare-access") return yield* self.cloudflareIdentity(r)
      const token = cookie(r, SESSION_COOKIE)
      if (token === "") return none
      const s = yield* findSession(self.store, token, self.sessionIssuers())
      if (s === undefined) return none
      return { identity: s.identity as Identity | undefined, owner: s.ownerId }
    })
  }

  /** What an identity may do; nothing when the policy can't be read. */
  authorize(id: Identity): Effect.Effect<Decision> {
    return Effect.map(Effect.result(this.authorizeChecked(id)), (res) =>
      res._tag === "Success" ? res.success : { matchedRoles: [], permissions: [] }
    )
  }

  /** What an identity may do: the policy's decision, or with none the provider-wide permissions. */
  authorizeChecked(id: Identity) {
    const self = this
    return Effect.gen(function* () {
      const d = yield* resolvePolicy(self.store, id, true).pipe(
        Effect.tapError((e) =>
          Effect.logError("Browser access policy lookup failed.").pipe(
            Effect.annotateLogs({ event: "auth.policy-failed", error: String(e.message) })
          )
        )
      )
      const out: Decision = d ?? { matchedRoles: [], permissions: [...(self.config?.permissions ?? [])] }
      return out
    })
  }

  /** POST /app/logout. */
  logout(r: AuthRequest): Effect.Effect<Response> {
    const self = this
    return Effect.gen(function* () {
      if (!self.direct()) return new Response(null, { status: 204 })
      const token = cookie(r, SESSION_COOKIE)
      if (token !== "") {
        const res = yield* Effect.result(deleteSession(self.store, token))
        if (res._tag === "Failure") {
          yield* Effect.logError("Could not end a browser session; it stays valid until it expires.").pipe(
            Effect.annotateLogs({ event: "auth.session-delete-failed", error: String(res.failure.message) })
          )
          return deny(503, { "Retry-After": "5" })
        }
      }
      const headers = new Headers({ "Set-Cookie": formatCookie(clearCookie(SESSION_COOKIE)) })
      return new Response(null, { status: 204, headers })
    })
  }

  // --- CSRF ---------------------------------------------------------------------------

  /** The request is for the configured origin's host. */
  exactHost(r: AuthRequest): boolean {
    const origin = this.config?.origin
    if (origin === undefined) return false
    return r.host === origin.slice(origin.indexOf("://") + 3)
  }

  /**
   * The common CSRF rule for state-changing and UI API calls: the UI marker header, the exact host, a
   * same-origin fetch, and the exact Origin on anything but GET.
   */
  sameOrigin(r: AuthRequest): boolean {
    const cfg = this.config
    if (cfg === undefined || header(r.headers, "X-Localbase-Ui") !== "1" || !this.exactHost(r)) return false
    const site = header(r.headers, "Sec-Fetch-Site")
    const origin = header(r.headers, "Origin")
    if (site !== "" && site !== "same-origin") return false
    if (origin !== "" && origin !== cfg.origin) return false
    return r.method === "GET" || origin === cfg.origin
  }

  /**
   * sameOrigin for a GET event stream (DESIGN §21.3). An EventSource cannot add X-Localbase-Ui, so it
   * rests on the session cookie, the exact host, and the browser's same-origin markers.
   */
  sameOriginStream(r: AuthRequest): boolean {
    const cfg = this.config
    if (cfg === undefined || r.method !== "GET" || !this.exactHost(r)) return false
    const site = header(r.headers, "Sec-Fetch-Site")
    const origin = header(r.headers, "Origin")
    if (site !== "" && site !== "same-origin") return false
    return origin === "" || origin === cfg.origin
  }

  // --- Cloudflare Access ----------------------------------------------------------------

  /**
   * The identity in a request's Cloudflare Access assertion. A request with no assertion, or one that
   * doesn't verify or isn't a person's, has none, and that is no error.
   */
  cloudflareIdentity(r: AuthRequest) {
    const self = this
    return Effect.gen(function* () {
      const none = { identity: undefined as Identity | undefined, owner: "" }
      const token = header(r.headers, "Cf-Access-Jwt-Assertion")
      const cfg = self.config
      if (token === "" || cfg === undefined || self.cfJWKS === undefined) return none
      const issuer = "https://" + cfg.provider.teamDomain
      const verified = yield* Effect.result(
        self.cfJWKS.verify(token, {
          algorithms: ["RS256"],
          issuer,
          audience: cfg.provider.audience,
          required: ["exp", "sub", "email"]
        })
      )
      if (verified._tag === "Failure") return none
      const claims = verified.success
      const sub = typeof claims["sub"] === "string" ? claims["sub"] : ""
      const email = typeof claims["email"] === "string" ? claims["email"] : ""
      const typ = typeof claims["type"] === "string" ? claims["type"] : ""
      if (
        !ASCII_SUB.test(sub) ||
        validEmail(email) === "" ||
        goToLower(email).startsWith("non_identity@") ||
        typ !== "app" ||
        Object.hasOwn(claims, "common_name") ||
        Object.hasOwn(claims, "service_token_id") ||
        claims["service_token_status"] === true
      )
        return none
      return {
        identity: { issuer, subject: sub, verifiedEmail: email } as Identity | undefined,
        owner: browserOwnerId("cloudflare-access", issuer, sub)
      }
    })
  }

  /** Where a Cloudflare Access session signs out, or "". */
  cloudflareLogout(): string {
    return this.config?.provider.kind === "cloudflare-access" ? "/cdn-cgi/access/logout" : ""
  }

  // --- login state ----------------------------------------------------------------------

  loginStateMAC(purpose: string, registration: string, data: Uint8Array): Buffer {
    return createHmac("sha256", this.stateKey).update(`${purpose}\0${registration}\0`).update(data).digest()
  }

  /** The state value for a registration, expiring at expires (ms). */
  newLoginState(registration: string, expiresMs: number): string {
    const body = Buffer.alloc(LOGIN_STATE_RANDOM + 8)
    randomBytes(LOGIN_STATE_RANDOM).copy(body)
    body.writeBigUInt64BE(BigInt(Math.floor(expiresMs / 1000)), LOGIN_STATE_RANDOM)
    return Buffer.concat([body, this.loginStateMAC("state", registration, body)]).toString("base64url")
  }

  /** What a state value stands for, if this process made it for a registration still configured. */
  loginStateOf(value: string): LoginState | undefined {
    if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) return undefined
    const raw = Buffer.from(value, "base64url")
    if (raw.length !== LOGIN_STATE_RANDOM + 8 + 32 || raw.toString("base64url") !== value) return undefined
    const body = raw.subarray(0, LOGIN_STATE_RANDOM + 8)
    const mac = raw.subarray(LOGIN_STATE_RANDOM + 8)
    for (const id of this.oidc.keys()) {
      if (timingSafeEqual(mac, this.loginStateMAC("state", id, body))) {
        const derive = (purpose: string) => this.loginStateMAC(purpose, id, body).toString("base64url")
        return {
          registration: id,
          verifier: derive("verifier"),
          nonce: derive("nonce"),
          expires: Number(body.readBigUInt64BE(LOGIN_STATE_RANDOM))
        }
      }
    }
    return undefined
  }

  /**
   * Whether this callback may use a state: nobody has finished with it and nobody else is using it now.
   * Only completed sign-ins stay here.
   */
  spendLoginState(value: string, expiresSec: number): boolean {
    if (this.spent.has(value)) return false
    const t = Date.now()
    for (const [k, until] of this.spent) if (until * 1000 <= t) this.spent.delete(k)
    while (this.spent.size >= MAX_SPENT_STATES) {
      const first = this.spent.keys().next()
      if (first.done === true) break
      this.spent.delete(first.value)
    }
    this.spent.set(value, expiresSec)
    return true
  }

  /** Gives a state back after a callback that signed nobody in. */
  unspendLoginState(value: string): void {
    this.spent.delete(value)
  }

  /** Whether a completed sign-in with this state is remembered (tests). */
  isSpent(value: string): boolean {
    return this.spent.has(value)
  }

  /** How many completed sign-ins are remembered (tests). */
  get spentStates(): number {
    return this.spent.size
  }

  // --- OpenID Connect -------------------------------------------------------------------

  private boundedJSON(resp: Response): Effect.Effect<unknown, IdPError> {
    const tooBig = new IdPError({ message: "Identity provider response exceeded its size limit." })
    const length = resp.headers.get("Content-Length")
    if (length !== null && Number(length) > MAX_IDP_RESPONSE) {
      return Effect.andThen(
        Effect.promise(async () => resp.body?.cancel().catch(() => {})),
        Effect.fail(tooBig)
      )
    }
    const asFailure = (e: unknown) => new IdPError({ message: e instanceof Error ? e.message : String(e) })
    return Effect.tryPromise({ try: () => readLimited(resp, MAX_IDP_RESPONSE), catch: asFailure }).pipe(
      Effect.flatMap((body) =>
        body.length > MAX_IDP_RESPONSE
          ? Effect.fail(tooBig)
          : Effect.try({ try: (): unknown => JSON.parse(new TextDecoder().decode(body)), catch: asFailure })
      )
    )
  }

  /** The provider's discovery document, fetched once and checked. */
  metadata(rt: OidcRuntime): Effect.Effect<OidcMetadata, IdPError> {
    const self = this
    return rt.lock.withPermit(
      Effect.gen(function* () {
        if (rt.meta !== undefined) return rt.meta
        const url = rt.reg.issuer.replace(/\/$/, "") + "/.well-known/openid-configuration"
        const discoveryFailed = () => new IdPError({ message: "OpenID Connect discovery failed." })
        const resp = yield* Effect.tryPromise({
          try: () => self.fetch(url, { headers: { Accept: "application/json" } }),
          catch: discoveryFailed
        })
        if (resp.status !== 200) {
          yield* Effect.promise(async () => resp.body?.cancel().catch(() => {}))
          return yield* Effect.fail(discoveryFailed())
        }
        const raw = yield* Effect.mapError(self.boundedJSON(resp), discoveryFailed)
        // decodeFields throws only DecodeError: a document Go's decoder refuses.
        const f = yield* Effect.try({
          try: () =>
            decodeFields(
              raw,
              {
                issuer: "string",
                authorization_endpoint: "string",
                token_endpoint: "string",
                jwks_uri: "string",
                response_types_supported: "strings",
                code_challenge_methods_supported: "strings",
                id_token_signing_alg_values_supported: "strings",
                token_endpoint_auth_methods_supported: "strings"
              },
              true
            ),
          catch: discoveryFailed
        })
        const list = (name: string): ReadonlyArray<string> | undefined => f[name] as ReadonlyArray<string> | undefined
        const m: OidcMetadata = {
          issuer: str(f, "issuer"),
          authorizationEndpoint: str(f, "authorization_endpoint"),
          tokenEndpoint: str(f, "token_endpoint"),
          jwksUri: str(f, "jwks_uri"),
          responseTypes: list("response_types_supported") ?? [],
          codeChallengeMethods: list("code_challenge_methods_supported") ?? [],
          signingAlgs: list("id_token_signing_alg_values_supported") ?? [],
          tokenAuthMethods: list("token_endpoint_auth_methods_supported")
        }
        const okAlg = m.signingAlgs.some((a) => ALLOWED_ALGS.includes(a))
        if (
          m.issuer !== rt.reg.issuer ||
          !m.responseTypes.includes("code") ||
          !m.codeChallengeMethods.includes("S256") ||
          !httpsURL(m.authorizationEndpoint) ||
          !httpsURL(m.tokenEndpoint) ||
          !httpsURL(m.jwksUri) ||
          !okAlg
        )
          return yield* fail("OpenID Connect discovery is incompatible.")
        const auth = rt.reg.clientAuthentication?.kind === "client-secret-basic" ? "client_secret_basic" : "none"
        if (!(m.tokenAuthMethods ?? ["client_secret_basic"]).includes(auth))
          return yield* fail("OpenID Connect token endpoint authentication is incompatible.")
        rt.meta = m
        rt.keys = new JWKS(m.jwksUri, self.fetch)
        return m
      })
    )
  }

  /** Trades an authorization code for a verified identity and its owner id. */
  exchange(rt: OidcRuntime, code: string, state: LoginState) {
    const self = this
    return Effect.gen(function* () {
      const cfg = self.config
      if (cfg === undefined) return yield* fail("browser access is off")
      const m = yield* self.metadata(rt)
      const form = new Map<string, Array<string>>([
        ["grant_type", ["authorization_code"]],
        ["code", [code]],
        ["redirect_uri", [cfg.origin + OIDC_CALLBACK_PATH]],
        ["code_verifier", [state.verifier]]
      ])
      const headers: Record<string, string> = {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded"
      }
      if (rt.reg.clientAuthentication === undefined || rt.reg.clientAuthentication.kind === "none") {
        form.set("client_id", [rt.reg.clientId])
      } else {
        const user = queryEscape(rt.reg.clientId) + ":" + queryEscape(rt.reg.clientAuthentication.clientSecret)
        headers["Authorization"] = "Basic " + Buffer.from(user).toString("base64")
      }
      const exchangeFailed = () => new IdPError({ message: "OpenID Connect token exchange failed." })
      const resp = yield* Effect.tryPromise({
        try: () => self.fetch(m.tokenEndpoint, { method: "POST", headers, body: encodeQuery(form) }),
        catch: exchangeFailed
      })
      if (resp.status !== 200) {
        yield* Effect.promise(async () => resp.body?.cancel().catch(() => {}))
        return yield* Effect.fail(exchangeFailed())
      }
      const raw = yield* Effect.mapError(self.boundedJSON(resp), exchangeFailed)
      // decodeFields throws only DecodeError: a response Go's decoder refuses.
      const idToken = yield* Effect.try({
        try: () => str(decodeFields(raw, { id_token: "string" }, true), "id_token"),
        catch: exchangeFailed
      })
      if (idToken === "" || idToken.length > 48 * 1024) return yield* Effect.fail(exchangeFailed())
      const keys = rt.keys
      if (keys === undefined) return yield* Effect.fail(exchangeFailed())
      const claims = yield* Effect.mapError(
        keys.verify(idToken, {
          algorithms: m.signingAlgs.filter((a) => ALLOWED_ALGS.includes(a)),
          issuer: rt.reg.issuer,
          audience: rt.reg.clientId,
          required: ["exp", "iat", "sub", "nonce"]
        }),
        (e) => new IdPError({ message: e.message })
      )
      const sub = typeof claims["sub"] === "string" ? claims["sub"] : ""
      const nonce = typeof claims["nonce"] === "string" ? claims["nonce"] : ""
      if (!ASCII_SUB.test(sub) || !sameString(nonce, state.nonce))
        return yield* fail("OpenID Connect nonce did not match.")
      const azpValue = claims["azp"]
      const hasAzp = typeof azpValue === "string"
      const azp = hasAzp ? azpValue : ""
      const aud = claims["aud"]
      const multiAud = Array.isArray(aud) && aud.length > 1
      if ((multiAud && azp !== rt.reg.clientId) || (!multiAud && hasAzp && azp !== rt.reg.clientId))
        return yield* fail("OpenID Connect authorized party did not match.")
      let verifiedEmail = ""
      if (claims["email_verified"] === true) {
        const email = typeof claims["email"] === "string" ? claims["email"] : ""
        if (validEmail(email) !== "") verifiedEmail = email
      }
      const id: Identity = { issuer: rt.reg.issuer, subject: sub, verifiedEmail }
      return { identity: id, owner: browserOwnerId("oidc", rt.reg.issuer, sub) }
    })
  }

  // --- login ----------------------------------------------------------------------------

  /** GET /app/login: a provider choice, a magic-link form, or a redirect to the identity provider. */
  startLogin(r: AuthRequest): Effect.Effect<Response> {
    const self = this
    return Effect.gen(function* () {
      const cfg = self.config
      if (cfg === undefined) return deny(404)
      if (cfg.provider.kind !== "direct") return redirect(cfg.origin + "/app")
      const regs = cfg.provider.registrations.filter((reg) => reg.kind !== "github-oauth")
      const q = queryOf(r.url)
      const id = queryGet(q, "provider")
      const given = q.has("provider")
      if (!given && regs.length > 1) {
        // Survives choosing a provider.
        const carry = queryGet(q, "switch") === "1" ? "&switch=1" : ""
        const links = regs
          .map(
            (reg) =>
              `<a class="btn btn-quiet w-full" href="/app/login?provider=${queryEscape(reg.id)}${carry}">Continue with ${htmlEscape(reg.name)}</a>`
          )
          .join("")
        return self.page(
          200,
          `<h1 class="welcome-title">Sign in to LocalBase</h1><nav class="mt-5 grid gap-2">` + links + "</nav>",
          CHOICE_CSP,
          "no-referrer"
        )
      }
      const reg = regs.find((x, i) => (!given && i === 0) || x.id === id)
      if (reg === undefined) {
        if (isHtml(r)) return self.page(404, NOT_HERE, FORM_CSP, "same-origin")
        return httpError("Identity provider not found.", 404, { "Cache-Control": "no-store" })
      }
      if (reg.kind === "magic-link")
        return self.page(
          200,
          `<h1 class="welcome-title">Sign in to LocalBase</h1><p class="mt-3 text-muted">Enter your invited email address, and we’ll send you a sign-in link.</p><form method="post" action="${MAGIC_REQUEST_PATH}?provider=${queryEscape(reg.id)}" class="mt-5 grid gap-3"><label class="grid gap-1 font-semibold">Email<input class="input font-normal" name="email" type="email" autocomplete="email" maxlength="320" required></label><button class="btn btn-primary w-full" type="submit">Email me a link</button></form>`,
          FORM_CSP,
          "same-origin"
        )
      const rt = self.oidc.get(reg.id)
      const m = rt === undefined ? undefined : yield* Effect.option(self.metadata(rt)).pipe(Effect.map(optionValue))
      if (m === undefined) {
        // A person opening the page gets words; anything else gets the usual answer.
        if (isHtml(r)) return self.page(503, NOT_ANSWERING, FORM_CSP, "same-origin")
        return deny(503)
      }
      const state = self.newLoginState(reg.id, Date.now() + LOGIN_STATE_TTL_MS)
      const started = self.loginStateOf(state)
      const verifier = started?.verifier ?? ""
      const nonce = started?.nonce ?? ""
      const endpoint = m.authorizationEndpoint
      const at = endpoint.indexOf("?")
      const params = at < 0 ? new Map<string, Array<string>>() : parseQuery(endpoint.slice(at + 1)).values
      const set: Record<string, string> = {
        response_type: "code",
        client_id: reg.clientId,
        redirect_uri: cfg.origin + OIDC_CALLBACK_PATH,
        scope: "openid profile email",
        state,
        nonce,
        code_challenge: s256(verifier),
        code_challenge_method: "S256"
      }
      for (const [k, v] of Object.entries(set)) params.set(k, [v])
      // "Use another account": only this request asks for the provider's chooser.
      if (queryGet(q, "switch") === "1") params.set("prompt", ["select_account"])
      const base = at < 0 ? endpoint : endpoint.slice(0, at)
      return redirect(
        base + "?" + encodeQuery(params),
        secureCookie(LOGIN_STATE_COOKIE, state, LOGIN_STATE_TTL_MS / 1000)
      )
    })
  }

  /** The OIDC callback. */
  completeLogin(r: AuthRequest): Effect.Effect<Response> {
    const self = this
    return Effect.gen(function* () {
      const cfg = self.config
      if (cfg === undefined) return deny(404)
      const failed = () => redirect(cfg.origin + "/app?signin=failed", clearCookie(LOGIN_STATE_COOKIE))
      const q = queryOf(r.url)
      const stateValue = queryGet(q, "state")
      const state = self.loginStateOf(stateValue)
      const cookieState = cookie(r, LOGIN_STATE_COOKIE)
      if (
        state === undefined ||
        state.expires * 1000 <= Date.now() ||
        !sameString(stateValue, cookieState) ||
        q.has("error")
      )
        return failed()
      const code = queryGet(q, "code")
      const rt = self.oidc.get(state.registration)
      if (code === "" || code.length > 8192 || rt === undefined) return failed()
      if (!self.spendLoginState(stateValue, state.expires)) return failed()
      const got = yield* Effect.result(self.exchange(rt, code, state))
      if (got._tag === "Failure") {
        self.unspendLoginState(stateValue)
        const now = Date.now()
        // Anyone can start a sign-in and fail it.
        if (self.failedLog.allow(now))
          yield* Effect.logWarning("OpenID Connect sign-in failed.").pipe(
            Effect.annotateLogs({
              event: "auth.signin-failed",
              error: got.failure.message,
              held_back: self.failedLog.flush(now)
            })
          )
        return failed()
      }
      return yield* self.establish(got.success.identity, got.success.owner)
    })
  }

  /** Says how many failed sign-ins were counted rather than logged: for shutdown. */
  logHeldBack(): Effect.Effect<void> {
    const n = this.failedLog.drain(Date.now())
    if (n === 0) return Effect.void
    return Effect.logWarning("Failed sign-ins were counted rather than logged.").pipe(
      Effect.annotateLogs({ event: "auth.signin-failed-summary", held_back: n })
    )
  }

  /**
   * Starts a session for a sign-in that is allowed something. One that isn't gets no session and a page
   * that says so. Authorizing also claims an invitation, so a first sign-in counts.
   */
  establish(id: Identity, owner: string): Effect.Effect<Response> {
    const self = this
    return Effect.gen(function* () {
      const cfg = self.config
      if (cfg === undefined) return deny(404)
      const failed = () => redirect(cfg.origin + "/app?signin=failed", clearCookie(LOGIN_STATE_COOKIE))
      const decided = yield* Effect.result(self.authorizeChecked(id))
      // Not knowing what they may do isn't knowing they may do nothing.
      if (decided._tag === "Failure") return failed()
      const d = decided.success
      if (d.permissions.length === 0) {
        yield* Effect.logInfo("A sign-in that has no permissions here was refused.").pipe(
          Effect.annotateLogs({ event: "auth.signin-denied", actor_id: owner })
        )
        const policy = yield* Effect.result(loadPolicy(self.store.sql))
        // With several providers, the command says which one this sign-in came through.
        const issuer = issuersOf(cfg).length > 1 ? id.issuer : ""
        const hasPolicy = policy._tag === "Failure" || policy.success !== undefined
        return self.page(
          403,
          noAccessPage(id.verifiedEmail, issuer, hasPolicy),
          FORM_CSP,
          "no-referrer",
          clearCookie(LOGIN_STATE_COOKIE)
        )
      }
      const token = yield* Effect.result(createSession(self.store, owner, id))
      if (token._tag === "Failure") return failed()
      yield* Effect.logInfo("Signed in.").pipe(
        Effect.annotateLogs({ event: "auth.signin", actor_id: owner, roles: d.matchedRoles.join(",") })
      )
      return redirect(
        cfg.origin + "/app",
        clearCookie(LOGIN_STATE_COOKIE),
        secureCookie(SESSION_COOKIE, token.success, SESSION_COOKIE_MAX_AGE)
      )
    })
  }

  // --- magic links ----------------------------------------------------------------------

  /** The magic-link registration, if there is one. */
  hasMagicLink(): Registration | undefined {
    if (!this.direct()) return undefined
    return this.config.provider.registrations.find((r) => r.kind === "magic-link")
  }

  /**
   * POST /app/login/magic. The response is the same whether or not the address can sign in, and comes
   * before the address is looked up; the link is issued and delivered in the background, by at most
   * MAGIC_LINK_WORKERS at once.
   */
  requestMagicLink(r: AuthRequest, deliver: Deliver): Effect.Effect<Response> {
    const self = this
    return Effect.gen(function* () {
      const done = () => self.page(200, CHECK_EMAIL, FORM_CSP, "same-origin")
      const reg = self.hasMagicLink()
      const cfg = self.config
      if (reg === undefined || cfg === undefined) return done()
      if (queryGet(queryOf(r.url), "provider") !== reg.id || !formOK(r, cfg.origin)) return done()
      const email = yield* readForm(r, 1024, "email")
      if (email === undefined || validEmail(email) === "") return done()
      if (self.magicWork.size >= MAGIC_LINK_WORKERS) {
        // The page reads the same either way. Whoever asked can ask again.
        const now = Math.floor(Date.now() / 1000)
        if (now - self.magicDropped >= 60) {
          self.magicDropped = now
          yield* Effect.logWarning("Magic-link requests were dropped because too many are being worked on.").pipe(
            Effect.annotateLogs({ event: "auth.magic-link-dropped" })
          )
        }
        return done()
      }
      const work = Effect.gen(function* () {
        const issued = yield* Effect.result(issueMagicLink(self.store, email, magicIssuer(cfg.origin)))
        if (issued._tag === "Failure") {
          // Sparingly, since anyone can ask as often as the database keeps failing.
          const now = Math.floor(Date.now() / 1000)
          if (now - self.magicFailed >= 60) {
            self.magicFailed = now
            yield* Effect.logError("A magic link could not be issued.").pipe(
              Effect.annotateLogs({ event: "auth.magic-link-issue-failed", error: String(issued.failure.message) })
            )
          }
          return
        }
        const { token, address } = issued.success
        if (token === "") return
        const sent = yield* Effect.result(deliver(address, cfg.origin + MAGIC_CALLBACK_PATH + "#" + token))
        if (sent._tag === "Failure") {
          const revoked = yield* Effect.result(revokeMagicLink(self.store, token))
          if (revoked._tag === "Failure")
            yield* Effect.logError("Could not revoke a magic link that was not delivered.").pipe(
              Effect.annotateLogs({ event: "auth.magic-link-revoke-failed", error: String(revoked.failure.message) })
            )
          yield* Effect.logWarning("Magic-link email delivery failed.").pipe(
            Effect.annotateLogs({ event: "auth.magic-link-delivery-failed", error: errorText(sent.failure) })
          )
        }
      })
      const fiber = yield* Effect.forkDetach(work)
      self.magicWork.add(fiber)
      fiber.addObserver(() => self.magicWork.delete(fiber))
      return done()
    })
  }

  /** Waits for the magic-link work in the background to finish (tests, and shutdown). */
  awaitMagicWork(): Effect.Effect<void> {
    return Effect.asVoid(Fiber.joinAll([...this.magicWork]).pipe(Effect.ignore))
  }

  /** How many magic links are being worked on. */
  get magicWorking(): number {
    return this.magicWork.size
  }

  /** GET /magic-link/callback: the token stays in the URL fragment and is posted by a hash-pinned script. */
  magicLinkPage(): Response {
    const sum = createHash("sha256").update(REDEEM_SCRIPT).digest("base64")
    const csp = `default-src 'none'; style-src 'self'; font-src 'self'; script-src 'sha256-${sum}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`
    const headers = new Headers({
      "Cache-Control": "no-store",
      "Content-Security-Policy": csp,
      "Content-Type": "text/html; charset=utf-8",
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff"
    })
    const body =
      pageOpen(this.stylesheet) +
      `<h1 class="welcome-title">Sign in to LocalBase</h1><p class="mt-3 text-muted">Continue to use this one-time sign-in link.</p><form method="post" action="${MAGIC_CALLBACK_PATH}" class="mt-5"><input name="token" type="hidden"><button class="btn btn-primary w-full" type="submit">Sign in</button></form></main><script>${REDEEM_SCRIPT}</script></html>`
    return new Response(body, { status: 200, headers })
  }

  /** POST /magic-link/callback. */
  completeMagicLink(r: AuthRequest): Effect.Effect<Response> {
    const self = this
    return Effect.gen(function* () {
      const cfg = self.config
      if (cfg === undefined) return deny(404)
      const failed = () => redirect(cfg.origin + "/app?signin=failed")
      if (self.hasMagicLink() === undefined || !formOK(r, cfg.origin)) return failed()
      const token = yield* readForm(r, 256, "token")
      if (token === undefined || token.length > 128) return failed()
      const id = yield* Effect.result(consumeMagicLink(self.store, token, magicIssuer(cfg.origin)))
      if (id._tag === "Failure" || id.success === undefined) return failed()
      return yield* self.establish(id.success, browserOwnerId("magic-link", id.success.issuer, id.success.subject))
    })
  }
}

const optionValue = <A>(o: { readonly _tag: "Some"; readonly value: A } | { readonly _tag: "None" }): A | undefined =>
  o._tag === "Some" ? o.value : undefined

/** subtle.ConstantTimeCompare == 1. */
const sameString = (a: string, b: string): boolean => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

const errorText = (e: DeliverFailure): string => e.message
