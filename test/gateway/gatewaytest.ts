// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * gatewaytest: a whole gateway on a scratch root, with the built-in catalog, a real store and a real
 * LLM manager that is never started, served on 127.0.0.1 at a port the system picks.
 */
import { afterAll, test } from "bun:test"
import { ConfigProvider, Effect, Exit, Layer, Logger, Scope, Tracer } from "effect"
import * as fs from "node:fs"
import { connect as netConnect } from "node:net"
import { DEFAULT_KEY_SCOPES, PERMISSIONS, type Principal, Resolver } from "../../src/auth/auth.ts"
import { type BrowserAccess, registration } from "../../src/auth/access.ts"
import { Browser, SESSION_COOKIE } from "../../src/auth/browser.ts"
import { issueLocalLink, LOCAL_COOKIE, LOCAL_ONCE_PATH } from "../../src/auth/local.ts"
import { createSession } from "../../src/auth/users.ts"
import { responseCookies } from "../../src/auth/web.ts"
import { Service, serviceDeps } from "../../src/runtime/service.ts"
import { make as makeVoices } from "../../src/voices/voices.ts"
import { makeUI } from "../../src/web/ui.ts"
import { Catalog } from "../../src/catalog/catalog.ts"
import { storedPlacement } from "../../src/library/placementChange.ts"
import { type Listening, listen } from "../../src/gateway/listener.ts"
import type { ConnLimits } from "../../src/netlimit/netlimit.ts"
import { type Config as GatewayConfig, Server } from "../../src/gateway/server.ts"
import { lockScoped } from "../../src/root/lock.ts"
import * as R from "../../src/root/root.ts"
import { LLM, llmDeps } from "../../src/runtime/llm.ts"
import { type Config, emptyConfig } from "../../src/store/config.ts"
import { createAPIKey } from "../../src/store/keys.ts"
import * as Store from "../../src/store/store.ts"
import type { Controller } from "../../src/memory/controller.ts"
import type { HostProvider } from "../../src/memory/host.ts"
import { GIB } from "../../src/memory/estimate.ts"
import { PressureMonitor } from "../../src/runtime/pressure.ts"
import { IdleRecovery } from "../../src/runtime/recovery.ts"
import { open as openLibrary } from "../../src/library/library.ts"
import { Recorder as UsageRecorder } from "../../src/usage/usage.ts"
import { cleanupStack, ensureFakeBackend, tempDir } from "../fixture.ts"
import { afterTest, inTest } from "../tempDirs.ts"
import { capture, type Captured } from "../runtime/logs.ts"
import { catalog, controller, freePort, installSparse, run, StepHost } from "../runtime/llmtest.ts"

export const CHAT_MODEL = "qwen3.5-9b-q4_k_m"
export const STT_MODEL = "whisper-base-en-q8_0"
export const EMBEDDING_MODEL = "qwen3-embedding-0.6b-q8_0"
export const DECISION_MODEL = "clef-flash-q4_k_m"

export const chatBody = (content: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ model: CHAT_MODEL, messages: [{ role: "user", content }], ...extra })

/** An answer read to its end, with its JSON and error envelope when it has them. */
export interface Answer {
  readonly status: number
  readonly headers: Headers
  readonly body: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly json: any
  readonly error: { readonly type?: string; readonly code?: string; readonly param?: string; readonly message?: string }
}

const parsed = (body: string): Pick<Answer, "json" | "error"> => {
  try {
    const json = JSON.parse(body)
    return { json, error: json?.error ?? {} }
  } catch {
    return { json: undefined, error: {} }
  }
}

export const answer = async (res: Response): Promise<Answer> => {
  const body = await res.text()
  return { status: res.status, headers: res.headers, body, ...parsed(body) }
}

export interface Sent {
  readonly token?: string
  readonly headers?: Record<string, string>
  /** An object is sent as JSON. */
  readonly body?: string | FormData | object | undefined
  readonly signal?: AbortSignal
}

const jsonHeader = { "Content-Type": "application/json" }
const encoded = (body: Sent["body"]): RequestInit =>
  body === undefined
    ? {}
    : body instanceof FormData
      ? { body }
      : { body: typeof body === "string" ? body : JSON.stringify(body), headers: jsonHeader }

/** What a retryable failure answers: 503, a code and when to come back. */
export const retryable = (r: Answer) => [r.status, r.error.code, (r.headers.get("retry-after") ?? "") !== ""]

/** A signed-in person. */
export const person = (id: string, permissions: ReadonlyArray<string> = PERMISSIONS, email = ""): Principal => ({
  kind: "browser-session",
  id,
  name: email,
  permissions,
  ...(email === "" ? {} : { identity: { issuer: PROVIDER, subject: id, verifiedEmail: email } })
})

export const PROVIDER = "https://idp.invalid"
export const SIGN_IN_ORIGIN = "https://lb.example"
export const SIGN_IN_HOST = "lb.example"

/** Browser sign-in by email link or through one provider, at SIGN_IN_ORIGIN. */
export const directAccess = (...permissions: ReadonlyArray<string>): BrowserAccess => ({
  origin: SIGN_IN_ORIGIN,
  permissions: [...permissions],
  provider: {
    kind: "direct",
    teamDomain: "",
    audience: "",
    registrations: [
      registration({ kind: "magic-link", id: "email", name: "Email" }),
      registration({
        kind: "oidc",
        id: "idp",
        name: "IdP",
        issuer: PROVIDER,
        clientId: "c",
        clientAuthentication: { kind: "none", clientSecret: "" }
      })
    ]
  }
})

/** What the UI's own requests carry with a session cookie. */
export const uiHeaders = (cookie: string, origin: string): Record<string, string> => ({
  Cookie: cookie,
  Origin: origin,
  "X-Localbase-Ui": "1",
  "Sec-Fetch-Site": "same-origin"
})

/** A test for each row, named by its first column. Unlike with test.each, a row may leave its last columns out. */
export const cases = <Row extends readonly [string, ...Array<unknown>]>(
  rows: ReadonlyArray<Row>,
  check: (...row: Row) => unknown,
  timeout?: number
): void => {
  for (const row of rows) test(row[0], () => check(...row) as Promise<void>, timeout)
}

/** Polls until ok() is true or ms pass. */
export const waitFor = async (ms: number, ok: () => boolean | Promise<boolean>): Promise<boolean> => {
  const end = Date.now() + ms
  for (;;) {
    if (await ok()) return true
    if (Date.now() > end) return false
    await new Promise((r) => setTimeout(r, 10))
  }
}

const sharedGateways = cleanupStack()
afterAll(sharedGateways.run)

export interface Gateway {
  readonly server: Server
  readonly usage: UsageRecorder | undefined
  readonly listening: Listening
  readonly url: string
  readonly root: R.Root
  readonly store: Store.Store
  readonly cat: Catalog
  readonly llm: LLM
  /** The memory controller over the host. */
  readonly memory: Controller
  readonly logs: ReturnType<typeof capture>
  /** A new API key with these scopes: its raw token. */
  key(...scopes: Array<string>): Promise<string>
  /** The same (chat and reading by default), with its id. */
  apiKey(scopes?: ReadonlyArray<string>, name?: string): Promise<{ readonly id: string; readonly raw: string }>
  fetch(path: string, init?: RequestInit & { readonly token?: string }): Promise<Response>
  send(method: string, path: string, o?: Sent): Promise<Answer>
  post(path: string, body: Sent["body"], token?: string): Promise<Answer>
  chat(content: string, extra?: Record<string, unknown>, o?: Omit<Sent, "body">): Promise<Answer>
  /** A request made in the process as someone, as the UI makes them. */
  as(who: Principal | undefined, method: string, path: string, body?: string): Promise<Answer>
  /** Takes the root's lock, as serving does, and returns the instance token's header. */
  instanceToken(): Promise<Record<string, string>>
  /** The headers of a page signed in at SIGN_IN_ORIGIN (with signIn). */
  session(owner?: string): Promise<Record<string, string>>
  /** Posts a local sign-in link's token as the sign-in page does. */
  redeem(token: string, headers?: Record<string, string>): Promise<Response>
  /** The headers of a page signed in with a new local link. */
  localSession(): Promise<Record<string, string>>
  /** The audit lines written so far. */
  audits(): ReadonlyArray<Captured>
  /** Everything logged so far. */
  logged(): string
}

export interface Options extends Partial<Omit<GatewayConfig, "store" | "catalog" | "resolver" | "llm">> {
  /** LOCALBASE_API_KEY. */
  readonly envKey?: string
  /** Leave the LLM unconfigured. */
  readonly noModel?: boolean
  /** Environment variables its requests see. Unless one says otherwise, the Hub is out of reach. */
  readonly env?: Record<string, string>
  /** The tracer requests run with. */
  readonly tracer?: Tracer.Tracer
  /** Another logger requests log to, besides the captured one. */
  readonly logger?: Logger.Logger<unknown, void>
  /** Connection caps. */
  readonly connLimits?: ConnLimits
  /** Counts request body bytes read by anything. */
  readonly onBodyRead?: (n: number) => void
  /** The whole gateway, as the route matrix has it: a speech-to-text runtime, browser access, voices and the UI. */
  readonly whole?: boolean
  /** Browser sign-in at SIGN_IN_ORIGIN granting these permissions (without whole). */
  readonly signIn?: ReadonlyArray<string>
  /** Browser access (with whole). */
  readonly access?: BrowserAccess
  /**
   * The LLM over the fake backend, with the chat, embedding and decision models installed (as sparse
   * files) and selected.
   */
  readonly fake?: boolean
  /** More models to install and select (with fake). */
  readonly moreModels?: ReadonlyArray<string>
  /** The memory host (fake); undefined is a roomy one. */
  readonly host?: HostProvider
  /** Count usage, with a recorder over the gateway's store. */
  readonly countUsage?: boolean
  /** The model library over the gateway's root (imports, backend choices). */
  readonly withLibrary?: boolean
  /** More of the gateway's configuration, made over its root and store before it is built. */
  readonly configure?: (env: {
    readonly root: R.Root
    readonly store: Store.Store
    readonly cat: Catalog
    readonly memory: Controller
  }) => Promise<Partial<GatewayConfig>>
}

export const newGateway = async (o: Options = {}): Promise<Gateway> => {
  const dir = tempDir("lb-gateway-")
  const root = await Effect.runPromise(R.init(dir))
  const store = await Effect.runPromise(Store.open(root.db))
  const cat = new Catalog(await catalog())
  const fake = o.fake === true
  const fakeModels = [CHAT_MODEL, EMBEDDING_MODEL, DECISION_MODEL, ...(o.moreModels ?? [])]
  if (fake) {
    fs.mkdirSync(root.modelsDir("llm"), { recursive: true, mode: 0o700 })
    for (const id of fakeModels) installSparse(root.modelsDir("llm"), cat.byId(id)!)
  }
  const cfg: Config = {
    ...emptyConfig(),
    llmHost: "127.0.0.1",
    llmPort: 25499,
    ctxSize: 8192,
    ctxMode: "auto",
    parallel: "1",
    ...(o.noModel === true
      ? {}
      : o.whole === true
        ? {
            active: { llm: CHAT_MODEL, stt: STT_MODEL },
            selected: { llm: fake ? fakeModels : [CHAT_MODEL], stt: [STT_MODEL] }
          }
        : fake
          ? { active: { llm: CHAT_MODEL }, selected: { llm: fakeModels } }
          : { active: { llm: CHAT_MODEL }, selected: { llm: [CHAT_MODEL] } }),
    root: root.dir,
    gatewayHost: "127.0.0.1",
    gatewayPort: 25498,
    sttHost: "127.0.0.1",
    sttPort: 25497
  }
  await Effect.runPromise(store.saveConfig(cfg))
  if (fake) cfg.llmPort = freePort()
  const memory = o.memory ?? controller(o.host ?? new StepHost(50))
  const llm = await run(
    LLM.make(
      llmDeps({
        root: root.dir,
        modelsDir: root.modelsDir("llm"),
        store,
        catalog: cat,
        memory,
        memoryGB: 64,
        ...(fake ? { binary: ensureFakeBackend(), queueCapacity: 4, queueTimeoutMs: 5000 } : {})
      }),
      cfg
    )
  )
  const usage = o.countUsage === true ? await Effect.runPromise(UsageRecorder.make(store)) : undefined
  const scope = await Effect.runPromise(Scope.make())
  const {
    envKey,
    noModel: _noModel,
    env,
    tracer,
    logger,
    connLimits,
    onBodyRead,
    whole,
    signIn,
    access,
    fake: _fake,
    moreModels: _moreModels,
    host: _host,
    countUsage: _countUsage,
    withLibrary,
    configure,
    ...rest
  } = o
  const resolver = new Resolver(store.sql, envKey ?? "", "either")
  let gw: Server | undefined
  const library = withLibrary === true ? await run(openLibrary(root, store, cat, [])) : undefined
  const extra: Partial<GatewayConfig> = library === undefined ? {} : { library }
  if (signIn !== undefined) Object.assign(extra, { browser: new Browser(store, root.dir, directAccess(...signIn)) })
  if (configure !== undefined) Object.assign(extra, await configure({ root, store, cat, memory }))
  if (whole === true) {
    const browser = new Browser(store, root.dir, access)
    const voices = makeVoices(store, root.dir)
    const stt = await run(
      Service.make(
        serviceDeps({
          modality: "stt",
          catalog: cat,
          store,
          memory,
          config: () => llm.config(),
          rootDir: root.dir,
          modelsDir: root.modelsDir("stt"),
          host: "127.0.0.1",
          port: 1
        })
      )
    )
    const ui = makeUI({
      store,
      catalog: cat,
      llm,
      memory,
      rootDir: root.dir,
      principal: (ar) =>
        gw === undefined ? Effect.succeed(undefined) : Effect.map(gw.access.principal(ar), (b) => b?.principal),
      signInEnabled: browser.enabled(),
      logoutURL: browser.cloudflareLogout(),
      call: (p, method, path, ct, body) =>
        gw === undefined ? Effect.die("no gateway") : gw.call(p, method, path, ct, body),
      voices: () => voices.list()
    })
    Object.assign(extra, {
      browser,
      voices,
      stt,
      ui: ui.handle,
      loginPages: ui.ui,
      placement: storedPlacement(store, "test")
    })
  }
  const logs = capture()
  const loggers = logger === undefined ? logs.layer : Logger.layer([logs.logger, logger])
  const variables = { ...process.env, HF_ENDPOINT: "http://127.0.0.1:1", HF_TOKEN: "", ...env }
  const surroundings = Layer.merge(
    loggers,
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: variables as Record<string, string> }))
  )
  const made = Server.make({
    store,
    catalog: cat,
    resolver,
    llm,
    noAuth: false,
    memory,
    root,
    runsDir: "",
    ...(usage !== undefined ? { usage } : {}),
    ...extra,
    ...rest
  }).pipe(Scope.provide(scope))
  // With a logger of its own, what the gateway logs outside requests (runs) goes there too.
  const server = await run(logger === undefined ? made : Effect.provide(made, loggers))
  gw = server
  const listened = listen(server, { host: "127.0.0.1", port: 0, connLimits, onBodyRead }).pipe(Scope.provide(scope))
  const traced = tracer === undefined ? listened : Effect.provideService(listened, Tracer.Tracer, tracer)
  const listening = await run(Effect.provide(traced, surroundings))
  const closeLater = inTest() ? afterTest : sharedGateways.add
  closeLater(async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void))
    const { stt, tts, image, video } = { ...extra, ...rest }
    for (const runtime of [llm, stt, tts, image, video])
      if (runtime !== undefined) await Effect.runPromise(Effect.provide(runtime.close(), loggers))
    await Effect.runPromise(store.close)
  })
  const url = `http://127.0.0.1:${listening.port}`
  const request: Gateway["fetch"] = (path, init = {}) => {
    const { token, ...rest } = init
    const headers = new Headers(rest.headers)
    if (token !== undefined) headers.set("Authorization", "Bearer " + token)
    return fetch(url + path, { ...rest, headers, redirect: "manual" })
  }
  const apiKey: Gateway["apiKey"] = async (scopes = DEFAULT_KEY_SCOPES, name = "test") => {
    const made = await Effect.runPromise(createAPIKey(store.sql, name, [...scopes]))
    return { id: made.key.id, raw: made.raw }
  }
  const send: Gateway["send"] = async (method, path, { token, headers, body, signal } = {}) => {
    const { headers: type, ...rest } = encoded(body)
    return answer(
      await request(path, {
        method,
        ...rest,
        ...(token === undefined || token === "" ? {} : { token }),
        ...(signal === undefined ? {} : { signal }),
        headers: { ...(type as Record<string, string>), ...headers }
      })
    )
  }
  const redeem: Gateway["redeem"] = (token, headers) =>
    request(LOCAL_ONCE_PATH, {
      method: "POST",
      body: new URLSearchParams({ token }).toString(),
      headers: {
        Origin: url,
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/x-www-form-urlencoded",
        ...headers
      }
    })
  return {
    server,
    usage,
    listening,
    url,
    root,
    store,
    cat,
    llm,
    memory,
    logs,
    key: async (...scopes) => (await apiKey(scopes)).raw,
    apiKey,
    fetch: request,
    send,
    post: (path, body, token) => send("POST", path, { body, ...(token === undefined ? {} : { token }) }),
    chat: (content, extra, o) => send("POST", "/v1/chat/completions", { ...o, body: chatBody(content, extra) }),
    as: async (who, method, path, body) => {
      const bytes = body === undefined ? undefined : new TextEncoder().encode(body)
      const got = await Effect.runPromise(
        server
          .call(who, method, path, body === undefined ? "" : "application/json", bytes)
          .pipe(Effect.provide(surroundings))
      )
      return answer(new Response(new Uint8Array(got.body), { status: got.status, headers: got.headers }))
    },
    instanceToken: async () => {
      await Effect.runPromise(lockScoped(root, "127.0.0.1", 1).pipe(Scope.provide(scope)))
      return { "X-Localbase-Instance-Token": root.instance!.instanceToken }
    },
    session: async (owner = "owner") => {
      const identity = { issuer: PROVIDER, subject: owner, verifiedEmail: "" }
      const token = await Effect.runPromise(createSession(store, owner, identity))
      return uiHeaders(`${SESSION_COOKIE}=${token}`, SIGN_IN_ORIGIN)
    },
    redeem,
    localSession: async () => {
      const cookies = responseCookies(await redeem(await Effect.runPromise(issueLocalLink(store.sql))))
      const cookie = cookies.find((c) => c.name === LOCAL_COOKIE)
      if (cookie === undefined) throw new Error("no session cookie")
      return uiHeaders(`${cookie.name}=${cookie.value}`, url)
    },
    audits: () => logs.records.filter((r) => String(r.ann["event"] ?? "").startsWith("audit.")),
    logged: () => JSON.stringify(logs.records)
  }
}

/** Once the LLM is running, leaves the machine almost no memory and has the gateway notice. */
export const runOutOfMemory = async (g: Gateway, host: StepHost): Promise<void> => {
  const recovery = new IdleRecovery(g.memory)
  recovery.add(g.llm)
  if (!(await waitFor(10_000, () => g.llm.running().modelId !== ""))) throw new Error("the model never ran")
  await Bun.sleep(200)
  host.avail = 5 * GIB
  await Effect.runPromise(new PressureMonitor(g.memory, recovery).poll.pipe(Effect.provide(g.logs.layer)))
}

/** A response read off the socket as sent. */
export interface RawResponse {
  readonly status: number
  readonly headers: Map<string, string>
  readonly body: string
  readonly error: Answer["error"]
}

/**
 * Sends a request byte for byte, so a method or target that fetch refuses to send still reaches the gateway,
 * and reads the answer to the end of the connection.
 */
export const raw = async (
  port: number,
  method: string,
  target: string,
  headers: Record<string, string> = {},
  body = "",
  hostHeader = `127.0.0.1:${port}`
): Promise<RawResponse> => {
  const chunks: Array<Uint8Array> = []
  let head = `${method} ${target} HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: close\r\n`
  for (const [k, v] of Object.entries(headers)) head += `${k}: ${v}\r\n`
  if (body !== "") head += `Content-Length: ${Buffer.byteLength(body)}\r\n`
  head += "\r\n" + body
  await new Promise<void>((resolve, reject) => {
    const sock = netConnect({ host: "127.0.0.1", port }, () => sock.write(head))
    sock.setTimeout(20_000, () => sock.destroy(new Error("timed out")))
    sock.on("data", (c: Buffer) => chunks.push(new Uint8Array(c)))
    sock.on("end", () => resolve())
    sock.on("close", () => resolve())
    sock.on("error", reject)
  })
  const text = Buffer.concat(chunks).toString("utf8")
  const split = text.indexOf("\r\n\r\n")
  const lines = text.slice(0, split).split("\r\n")
  const status = Number(lines[0]?.split(" ")[1] ?? 0)
  const hs = new Map<string, string>()
  for (const l of lines.slice(1)) {
    const i = l.indexOf(":")
    if (i > 0) hs.set(l.slice(0, i).toLowerCase(), l.slice(i + 1).trim())
  }
  let rest = text.slice(split + 4)
  if (method === "HEAD") rest = ""
  else if (hs.get("transfer-encoding") === "chunked") {
    let out = ""
    for (;;) {
      const nl = rest.indexOf("\r\n")
      const n = parseInt(rest.slice(0, nl), 16)
      if (!(n > 0)) break
      out += rest.slice(nl + 2, nl + 2 + n)
      rest = rest.slice(nl + 2 + n + 2)
    }
    rest = out
  }
  return { status, headers: hs, body: rest, error: parsed(rest).error }
}
