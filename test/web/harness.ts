// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The pages, asked for as a browser asks. `openApp` is a UI for one person over a fake API: `get` a
 * page or `post` a form, read `api.sent` for what reached the gateway, and `expectText` for what the
 * page says.
 */
import { expect } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import type { Principal } from "../../src/auth/auth.ts"
import type { Catalog } from "../../src/catalog/catalog.ts"
import type { Library } from "../../src/library/library.ts"
import type { Controller } from "../../src/memory/controller.ts"
import { LLM, llmDeps } from "../../src/runtime/llm.ts"
import { type Config, emptyConfig } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import type { APIResult } from "../../src/web/api.ts"
import type { Deps, LLMView } from "../../src/web/core.ts"
import { CSRF_COOKIE, CSRF_HEADER } from "../../src/web/csrf.ts"
import { makeUI } from "../../src/web/ui.ts"
import { ensureFakeBackend } from "../fixture.ts"
import { run } from "../library/helpers.ts"
import { capture } from "../runtime/logs.ts"
import { StepHost, catalog, controller, installSparse, tempDir } from "../runtime/llmtest.ts"

export const CHAT_MODEL = "qwen3.5-4b-q4_k_m"
export const OTHER_CHAT_MODEL = "qwen3.8-27b-q4_k_m"
const HOST = "127.0.0.1:2273"

export const bytes = (s: string) => new TextEncoder().encode(s)
export const base64 = (b: string | Uint8Array) => Buffer.from(b).toString("base64")

// ---- the API behind the pages

export interface APICall {
  readonly principal: Principal | undefined
  readonly method: string
  readonly path: string
  readonly contentType: string
  readonly body: Uint8Array
  readonly text: string
  /** A JSON body's object, or {}. */
  readonly json: Record<string, unknown>
}

/** A JSON answer, one with a status, or bytes. */
export type Reply = string | object | readonly [status: number, body: string | object] | APIResult
type Replies = Record<string, Reply | ((call: APICall) => Reply | Promise<Reply>)>

const isResult = (r: Reply): r is APIResult =>
  typeof r === "object" && "status" in r && "body" in r && r.body instanceof Uint8Array

const toResult = (reply: Reply): APIResult => {
  if (isResult(reply)) return reply
  const [status, body] = Array.isArray(reply) ? (reply as [number, string | object]) : [200, reply]
  return { status, body: bytes(typeof body === "string" ? body : JSON.stringify(body)) }
}

const readJSON = (text: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** Answers each call by the longest "METHOD /path" (or "/path") it starts with, else with {}. */
export class FakeAPI {
  readonly calls: Array<APICall> = []
  constructor(public replies: Replies = {}) {}

  readonly call: NonNullable<Deps["call"]> = (principal, method, path, contentType, body = new Uint8Array()) =>
    Effect.promise(async () => {
      const text = new TextDecoder().decode(body)
      const call = { principal, method, path, contentType, body, text, json: readJSON(text) }
      this.calls.push(call)
      const key = Object.keys(this.replies)
        .filter((k) => `${method} ${path}`.startsWith(k) || path.startsWith(k))
        .sort((a, b) => b.length - a.length)[0]
      const reply = key === undefined ? {} : this.replies[key]!
      return toResult(
        typeof reply === "function" ? await (reply as (c: APICall) => Reply | Promise<Reply>)(call) : reply
      )
    })

  /** The calls that change something. */
  get changes(): Array<APICall> {
    return this.calls.filter((c) => c.method !== "GET")
  }
  /** Their JSON bodies. */
  get sent(): Array<Record<string, unknown>> {
    return this.changes.map((c) => c.json)
  }
  get last(): APICall {
    return this.calls[this.calls.length - 1]!
  }
  clear(): void {
    this.calls.length = 0
  }
}

// ---- the app

export interface Answer {
  readonly status: number
  readonly headers: Headers
  readonly body: string
  readonly raw: Uint8Array
  /** The page's main element. */
  readonly main: string
}

type HeaderValues = Record<string, string | undefined>
type Form = Record<string, string | ReadonlyArray<string>>

export interface AppOptions extends Partial<Omit<Deps, "principal" | "call">> {
  /** What the person may do; "no-auth" for a gateway without sign-in. */
  readonly as?: ReadonlyArray<string> | Principal | "no-auth"
  readonly api?: Replies
}

export const person = (permissions: ReadonlyArray<string>): Principal => ({
  kind: "browser-session",
  id: "u",
  name: "someone@example.test",
  permissions: [...permissions]
})

const SESSION = "test-session-0123456789abcdefghijklmnop"

export const openApp = ({ as = "no-auth", api: replies, ...deps }: AppOptions = {}) => {
  const api = new FakeAPI(replies)
  const logged = capture()
  const who = { principal: as === "no-auth" ? undefined : "kind" in as ? as : person(as) }
  const web = makeUI({
    rootDir: tempDir(),
    call: api.call,
    ...(as === "no-auth"
      ? { noAuth: true }
      : { signInEnabled: true, principal: () => Effect.sync(() => who.principal) }),
    ...deps
  })
  const send = async (
    method: string,
    url: string,
    headers: HeaderValues = {},
    body?: string | Uint8Array | ReadableStream<Uint8Array>
  ): Promise<Answer> => {
    const { Host: host = HOST, ...rest } = headers
    const h = new Headers()
    for (const [name, value] of Object.entries(rest)) if (value !== undefined) h.set(name, value)
    const request = { method, url, host, headers: h, ...(body === undefined ? {} : { body }) }
    const res = await run(web.handle(request).pipe(Effect.provide(logged.layer)))
    const raw = new Uint8Array(await res.arrayBuffer())
    const text = new TextDecoder().decode(raw)
    const main = /<main id="main"[\s\S]*?<\/main>/.exec(text)?.[0] ?? ""
    return { status: res.status, headers: res.headers, body: text, raw, main }
  }
  /** What the app's own pages send with a change; a header set to undefined is left out. */
  const own: HeaderValues = {
    "HX-Request": "true",
    "X-Localbase-Ui": "1",
    "Sec-Fetch-Site": "same-origin",
    Cookie: `${CSRF_COOKIE}=${SESSION}`,
    [CSRF_HEADER]: web.ui.csrf.tokenFor(SESSION)
  }
  return {
    api,
    logged,
    ui: web.ui,
    patterns: web.patterns,
    send,
    get: (url: string, headers?: HeaderValues) => send("GET", url, headers),
    /** A form the app's own page posts. */
    post: (url: string, form: Form = {}, headers: HeaderValues = {}) => {
      const body = new URLSearchParams()
      for (const [name, value] of Object.entries(form)) for (const v of [value].flat()) body.append(name, String(v))
      return send(
        "POST",
        url,
        { ...own, "Content-Type": "application/x-www-form-urlencoded", ...headers },
        body.toString()
      )
    },
    /** A form with files, or a raw body, the app's own page posts. */
    upload: (
      url: string,
      fields: Record<string, string>,
      files: Record<string, readonly [name: string, content: string | Uint8Array]>
    ) => {
      const { body, contentType } = multipart(fields, files)
      return send("POST", url, { ...own, "Content-Type": contentType }, body)
    },
    /** A form the page posts, as a browser encodes it. */
    sendForm: async (url: string, form: FormData) => {
      const encoded = new Response(form)
      const type = encoded.headers.get("Content-Type")!
      return send("POST", url, { ...own, "Content-Type": type }, await encoded.bytes())
    },
    sendOwn: (url: string, contentType: string, body: ReadableStream<Uint8Array>) =>
      send("POST", url, { ...own, "Content-Type": contentType }, body),
    /** Changes what the person may do. */
    allow: (permissions: ReadonlyArray<string>) => void (who.principal = person(permissions)),
    signOut: () => void (who.principal = undefined)
  }
}
export type App = ReturnType<typeof openApp>

const multipart = (
  fields: Record<string, string>,
  files: Record<string, readonly [name: string, content: string | Uint8Array]>
) => {
  const boundary = "testboundary0123456789"
  const part = (disposition: string, content: string | Uint8Array) =>
    Buffer.concat([
      bytes(`--${boundary}\r\nContent-Disposition: form-data; ${disposition}\r\n\r\n`),
      Buffer.from(content),
      bytes("\r\n")
    ])
  const parts = [
    ...Object.entries(fields).map(([name, value]) => part(`name="${name}"`, value)),
    ...Object.entries(files).map(([name, [filename, content]]) =>
      part(`name="${name}"; filename="${filename}"\r\nContent-Type: application/octet-stream`, content)
    ),
    bytes(`--${boundary}--\r\n`)
  ]
  return { body: new Uint8Array(Buffer.concat(parts)), contentType: `multipart/form-data; boundary=${boundary}` }
}

// ---- what the app runs over

/** A root holding these catalog models' files, at their expected sizes. */
export const installedRoot = (cat: Catalog, ...ids: ReadonlyArray<string>): string => {
  const root = tempDir()
  installModels(root, cat, ids)
  return root
}

/** Puts these catalog models' files in root, at their expected sizes. */
export const installModels = (root: string, cat: Catalog, ids: ReadonlyArray<string>): void => {
  for (const id of ids) {
    const spec = cat.byId(id)
    if (spec === undefined) throw new Error(`no model ${id}`)
    const dir = join(root, "models", spec.kind)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    installSparse(dir, spec)
  }
}

/** A runtime that only answers what pages read of it. */
const idleLLM = (config: Config): LLMView => ({
  config: () => config,
  defaultModel: () => Effect.succeed({ modelId: "", preferred: "", reason: "" }),
  running: () => ({ modelId: "", plan: undefined, active: 0 }),
  snapshot: () => ({
    state: "disabled",
    modelId: "",
    slots: 0,
    active: 0,
    waiting: 0,
    capacity: 0,
    accepting: false
  })
})

export interface ComputerOptions {
  readonly installed?: ReadonlyArray<string>
  /** Models with an unfinished 2 GB download. */
  readonly partial?: ReadonlyArray<string>
  /** Selected models by kind (default: none). */
  readonly selected?: Record<string, Array<string>>
  /** The default model of each kind. */
  readonly active?: Record<string, string>
}

/** Deps of a computer with the built-in catalog, a store and memory, and an idle runtime. */
export const computer = async ({ installed = [], partial = [], selected = {}, active = {} }: ComputerOptions = {}) => {
  const cat = await catalog()
  const rootDir = installedRoot(cat, ...installed)
  for (const id of partial) {
    const spec = cat.byId(id)
    if (spec === undefined) throw new Error(`no model ${id}`)
    const dir = join(rootDir, "models", spec.kind)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = join(dir, `${spec.artifacts[0]!.filename}.partial`)
    fs.writeFileSync(file, "", { mode: 0o600 })
    fs.truncateSync(file, 2_000_000_000)
  }
  return {
    catalog: cat,
    rootDir,
    store: await run(Store.open(join(rootDir, "local-base.db"))),
    memory: controller(new StepHost(48)),
    llm: idleLLM({ ...emptyConfig(), selected, active })
  }
}

/** A real runtime over these chat models, never started; the first is active. */
const chatRuntime = (
  deps: { rootDir: string; store: Store.Store; catalog: Catalog; memory: Controller; library?: Library },
  selected: ReadonlyArray<string>
) => {
  const config = {
    ...emptyConfig(),
    root: deps.rootDir,
    ctxSize: 8192,
    ctxMode: "auto",
    parallel: "1",
    active: selected[0] === undefined ? {} : { llm: selected[0] },
    selected: { llm: [...selected] }
  }
  const { rootDir: root, library, ...rest } = deps
  const gate = library === undefined ? {} : { gate: library.gate() }
  const modelsDir = join(root, "models/llm")
  return run(
    LLM.make(llmDeps({ ...rest, ...gate, root, modelsDir, memoryGB: 64, binary: ensureFakeBackend() }), config)
  )
}

/** The same with a real runtime over the installed chat models. */
export const chatComputer = async (...installed: ReadonlyArray<string>) => {
  const deps = await computer({ installed })
  return { ...deps, llm: await chatRuntime(deps, installed), listenAddr: () => HOST }
}

/** A library of imports, with a real runtime over some of its catalog's chat models. */
export const libraryComputer = async (library: Library, selected: ReadonlyArray<string>) => {
  const { store, catalog, root } = library
  const deps = { library, store, catalog, rootDir: root.dir, memory: controller(new StepHost(48)) }
  return { ...deps, llm: await chatRuntime(deps, selected) }
}

// ---- reading pages

export const count = (text: string, part: string | RegExp) => text.split(part).length - 1

/** What a page says, and what it must not. */
export const expectText = (text: string, says: ReadonlyArray<string>, never: ReadonlyArray<string> = []): void => {
  expect({
    missing: says.filter((want) => !text.includes(want)),
    shown: never.filter((gone) => text.includes(gone))
  }).toEqual({ missing: [], shown: [] })
}
