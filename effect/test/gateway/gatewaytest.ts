// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * gatewaytest: a whole gateway on a scratch root, with the built-in catalog, a real store and a real
 * LLM manager that is never started, served on 127.0.0.1 at a port the system picks.
 */
import { afterAll } from "bun:test"
import { Effect, Exit, Logger, Scope, Tracer } from "effect"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { connect as netConnect } from "node:net"
import { Resolver } from "../../src/auth/auth.ts"
import type { BrowserAccess } from "../../src/auth/access.ts"
import { Browser } from "../../src/auth/browser.ts"
import { Service, serviceDeps } from "../../src/runtime/service.ts"
import { make as makeVoices } from "../../src/voices/voices.ts"
import { makeUI } from "../../src/web/ui.ts"
import type { Catalog } from "../../src/catalog/catalog.ts"
import { storedPlacement } from "../../src/gateway/admin/models/models.ts"
import { type Listening, listen } from "../../src/gateway/listener.ts"
import type { ConnLimits } from "../../src/netlimit/netlimit.ts"
import { type Config as GatewayConfig, Server } from "../../src/gateway/server.ts"
import * as R from "../../src/root/root.ts"
import { LLM, llmDeps } from "../../src/runtime/llm.ts"
import { type Config, emptyConfig } from "../../src/store/config.ts"
import { createAPIKey } from "../../src/store/keys.ts"
import * as Store from "../../src/store/store.ts"
import type { Controller } from "../../src/memory/controller.ts"
import type { HostProvider } from "../../src/memory/host.ts"
import { open as openLibrary } from "../../src/library/library.ts"
import { Recorder as UsageRecorder } from "../../src/usage/usage.ts"
import { ensureFakeBackend } from "../fixture.ts"
import { capture } from "../runtime/logs.ts"
import { catalog, controller, freePort, installSparse, run, StepHost } from "../runtime/llmtest.ts"

export const CHAT_MODEL = "qwen3.5-9b-q4_k_m"
export const STT_MODEL = "whisper-base-en-q8_0"
export const EMBEDDING_MODEL = "qwen3-embedding-0.6b-q8_0"
export const DECISION_MODEL = "clef-flash-q4_k_m"

/** A chat body for the chat model (gatewaytest.ChatBody). */
export const chatBody = (content: string): string =>
  JSON.stringify({ model: CHAT_MODEL, messages: [{ role: "user", content }] })

/** Polls until ok() is true or ms pass (gatewaytest.WaitFor). */
export const waitFor = async (ms: number, ok: () => boolean | Promise<boolean>): Promise<boolean> => {
  const end = Date.now() + ms
  for (;;) {
    if (await ok()) return true
    if (Date.now() > end) return false
    await new Promise((r) => setTimeout(r, 10))
  }
}

const cleanups: Array<() => Promise<void>> = []
const dirs: Array<string> = []
afterAll(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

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
  /** What the gateway logged. */
  readonly logs: ReturnType<typeof capture>
  /** A new API key with these scopes: its raw token. */
  key(...scopes: Array<string>): Promise<string>
  fetch(path: string, init?: RequestInit & { readonly token?: string }): Promise<Response>
}

export interface Options extends Partial<Omit<GatewayConfig, "store" | "catalog" | "resolver" | "llm" | "memory">> {
  /** LOCALBASE_API_KEY. */
  readonly envKey?: string
  /** Leave the LLM unconfigured. */
  readonly noModel?: boolean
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
  /** Browser access (with whole). */
  readonly access?: BrowserAccess
  /**
   * The LLM over the Go fake backend, with the chat, embedding and decision models installed (as
   * sparse files) and selected: Go's newTestGateway.
   */
  readonly fake?: boolean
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
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-gateway-")))
  dirs.push(dir)
  const root = await Effect.runPromise(R.init(dir))
  const store = await Effect.runPromise(Store.open(root.db))
  const cat = await catalog()
  const fake = o.fake === true
  const fakeModels = [CHAT_MODEL, EMBEDDING_MODEL, DECISION_MODEL]
  if (fake) {
    fs.mkdirSync(root.modelsDir("llm"), { recursive: true, mode: 0o700 })
    for (const id of fakeModels) installSparse(root.modelsDir("llm"), cat.byId(id)!)
  }
  const cfg: Config = {
    ...emptyConfig(),
    host: "127.0.0.1",
    port: 25499,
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
    sttHost: "127.0.0.1"
  }
  await Effect.runPromise(store.saveConfig(cfg))
  if (fake) cfg.port = await freePort()
  const memory = controller(o.host ?? new StepHost(50))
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
    tracer,
    logger,
    connLimits,
    onBodyRead,
    whole,
    access,
    fake: _fake,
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
  const made = Server.make({
    store,
    catalog: cat,
    resolver,
    llm,
    noAuth: false,
    memoryGB: 64,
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
  const listening = await run(Effect.provide(traced, loggers))
  cleanups.push(async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void))
    await Effect.runPromise(llm.close())
    await Effect.runPromise(store.close)
  })
  const url = `http://127.0.0.1:${listening.port}`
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
    key: async (...scopes) => (await Effect.runPromise(createAPIKey(store.sql, "test", scopes))).raw,
    fetch: (path, init = {}) => {
      const { token, ...rest } = init
      const headers = new Headers(rest.headers)
      if (token !== undefined) headers.set("Authorization", "Bearer " + token)
      return fetch(url + path, { ...rest, headers, redirect: "manual" })
    }
  }
}

/** A response read off the socket as sent. */
export interface RawResponse {
  readonly status: number
  readonly headers: Map<string, string>
  readonly body: string
}

/**
 * Sends a request byte for byte, so a method or target that fetch refuses to send still reaches the
 * gateway (route_matrix_test's raw), and reads the answer to the end of the connection.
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
  return { status, headers: hs, body: rest }
}
