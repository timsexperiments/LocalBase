// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Go tests' helpers (connect_test.go's connectUI and person, csrf_test.go's withCSRF, chat_test.go's
 * get): a UI over a scratch root, requests as httptest builds them, and answers read back.
 */
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import type { Principal } from "../../src/auth/auth.ts"
import { emptyConfig } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import { LLM, llmDeps } from "../../src/runtime/llm.ts"
import type { Catalog } from "../../src/catalog/catalog.ts"
import type { Config } from "../../src/store/config.ts"
import type { APIResult, Deps, LLMView, UI } from "../../src/web/core.ts"
import { CSRF_COOKIE, CSRF_HEADER } from "../../src/web/core.ts"
import { makeUI, type WebUI } from "../../src/web/ui.ts"
import { ensureFakeBackend } from "../fixture.ts"
import { StepHost, catalog, controller, installSparse, run, tempDir } from "../runtime/llmtest.ts"

export const CONNECT_MODEL_A = "qwen3.5-4b-q4_k_m"
export const CONNECT_MODEL_B = "qwen3.8-27b-q4_k_m"

export const person = (...perms: Array<string>): Principal => ({
  kind: "browser-session",
  id: "u",
  name: "someone@example.test",
  permissions: perms
})

/** What a fake API sees of a call. */
export type APICall = (
  p: Principal | undefined,
  method: string,
  path: string,
  ctype: string,
  body: Uint8Array | undefined
) => APIResult

export const answer = (status: number, body: string): APIResult => ({ status, body: new TextEncoder().encode(body) })

export const bodyJSON = (b: Uint8Array | undefined): Record<string, unknown> =>
  b === undefined ? {} : (JSON.parse(new TextDecoder().decode(b)) as Record<string, unknown>)

/** The deps of a UI with no store, catalog or runtime. */
export const plainUI = (d: Partial<Deps> = {}): WebUI => makeUI({ rootDir: tempDir(), ...d })

/** Deps whose principal is p (signed in through a provider), or --no-auth when p is undefined. */
export const signedIn = (p: Principal | undefined): Partial<Deps> =>
  p === undefined ? { noAuth: true } : { signInEnabled: true, principal: () => Effect.succeed(p) }

export const wrap =
  (call: APICall): Deps["call"] =>
  (p, m, path, ct, b) =>
    Effect.sync(() => call(p, m, path, ct, b))

/** connectUI: a UI on a scratch root, with the given chat models installed and a real LLM runtime. */
export const connectUI = async (
  p: Principal | undefined,
  call: APICall,
  listen: string,
  ...installed: Array<string>
): Promise<WebUI & { dir: string }> => {
  const dir = tempDir()
  const store = await Effect.runPromise(Store.open(join(dir, "local-base.db")))
  const cat = await catalog()
  const models = join(dir, "models", "llm")
  fs.mkdirSync(models, { recursive: true, mode: 0o700 })
  const selected: Array<string> = []
  const active: Record<string, string> = {}
  installed.forEach((id, i) => {
    const s = cat.byId(id)
    if (s === undefined) throw new Error("no catalog entry " + id)
    installSparse(models, s)
    selected.push(id)
    if (i === 0) active.llm = id
  })
  const cfg = {
    ...emptyConfig(),
    root: dir,
    ctxSize: 8192,
    ctxMode: "auto",
    parallel: "1",
    active,
    selected: { llm: selected }
  }
  const mem = controller(new StepHost(48))
  const llm = await run(
    LLM.make(
      llmDeps({
        root: dir,
        modelsDir: models,
        store,
        catalog: cat,
        memory: mem,
        memoryGB: 64,
        binary: ensureFakeBackend()
      }),
      cfg
    )
  )
  const web = makeUI({
    ...signedIn(p),
    call: wrap(call),
    catalog: cat,
    store,
    llm,
    rootDir: dir,
    memory: mem,
    listenAddr: () => listen
  })
  return { ...web, dir }
}

export interface Answer {
  readonly status: number
  readonly headers: Headers
  readonly body: string
}

const read = async (res: Response): Promise<Answer> => ({
  status: res.status,
  headers: res.headers,
  body: await res.text()
})

/** A GET as httptest.NewRequest makes it, with Host 127.0.0.1:2273 unless headers name another. */
export const get = (web: WebUI, target: string, headers: Record<string, string> = {}): Promise<Answer> => {
  const h = new Headers()
  let host = "127.0.0.1:2273"
  for (const [k, v] of Object.entries(headers)) {
    if (k === "Host") host = v
    else h.set(k, v)
  }
  return Effect.runPromise(web.handle({ method: "GET", url: target, host, headers: h })).then(read)
}

export const TEST_CSRF_SESSION = "test-session-0123456789abcdefghijklmnop"

/** withCSRF: the session cookie and its token, as the page sends them. */
export const withCSRF = (u: UI, h: Headers, session: string = TEST_CSRF_SESSION) => {
  const cookie = h.get("Cookie")
  h.set("Cookie", (cookie === null ? "" : cookie + "; ") + `${CSRF_COOKIE}=${session}`)
  h.set(CSRF_HEADER, u.csrfFor(session))
}

/** An htmx form post from the app's own page, with a CSRF token unless csrf is false. */
export const post = (
  web: WebUI,
  path: string,
  form: Record<string, string | Array<string>> | URLSearchParams,
  opts: { csrf?: boolean; edit?: (h: Headers) => void; host?: string } = {}
): Promise<Answer> => {
  const body = new URLSearchParams()
  if (form instanceof URLSearchParams) form.forEach((v, k) => body.append(k, v))
  else for (const [k, v] of Object.entries(form)) for (const x of Array.isArray(v) ? v : [v]) body.append(k, x)
  const h = new Headers({
    "Content-Type": "application/x-www-form-urlencoded",
    "HX-Request": "true",
    "X-Localbase-Ui": "1"
  })
  if (opts.csrf !== false) withCSRF(web.ui, h)
  opts.edit?.(h)
  return Effect.runPromise(
    web.handle({ method: "POST", url: path, host: opts.host ?? "127.0.0.1:2273", headers: h, body: body.toString() })
  ).then(read)
}

/** Go's url.Values.Encode of the body, decoded back for comparison. */
export const sameJSON = (a: unknown, b: unknown): boolean => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b))

const sortKeys = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (typeof v === "object" && v !== null)
    return Object.fromEntries(
      Object.entries(v)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, x]) => [k, sortKeys(x)])
    )
  return v
}

/** A runtime that only answers what the Studio reads: its configuration (runtime.NewLLM without a backend). */
export const llmView = (cfg: Config): LLMView => ({
  config: () => cfg,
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

/** A configuration that selects models (store.Config with Selected and Active). */
export const configWith = (selected: Record<string, Array<string>>, active: Record<string, string> = {}): Config => ({
  ...emptyConfig(),
  selected,
  active
})

/** installedRoot: a scratch root with the models' files at their expected sizes. */
export const installedRoot = (cat: Catalog, ...ids: Array<string>): string => {
  const root = tempDir()
  for (const id of ids) {
    const s = cat.byId(id)
    if (s === undefined) throw new Error("no model " + id)
    const dir = join(root, "models", s.kind)
    fs.mkdirSync(dir, { recursive: true })
    for (const a of s.artifacts) {
      fs.writeFileSync(join(dir, a.filename), "")
      fs.truncateSync(join(dir, a.filename), a.expectedSizeBytes)
    }
  }
  return root
}

/** The page's main element (Go's mainRe). */
export const mainOf = (body: string): string => /<main id="main"[\s\S]*?<\/main>/.exec(body)?.[0] ?? ""

/** A recording fake API (lab_test.go's fakeAPI). */
export class FakeAPI {
  method = ""
  path = ""
  ctype = ""
  body: Uint8Array | undefined = undefined
  reply: APIResult = { status: 200, body: new Uint8Array() }
  readonly calls: Array<string> = []
  readonly call: APICall = (_p, method, path, ctype, body) => {
    this.method = method
    this.path = path
    this.ctype = ctype
    this.body = body
    this.calls.push(`${method} ${path} ${ctype}`)
    return this.reply
  }
  get bodyText(): string {
    return new TextDecoder().decode(this.body ?? new Uint8Array())
  }
}

/** A request with any method, headers and body, as httptest.NewRequest makes it. */
export const send = (
  web: WebUI,
  method: string,
  target: string,
  headers: Record<string, string> = {},
  body?: string | Uint8Array
): Promise<Answer> => {
  const h = new Headers()
  let host = "127.0.0.1:2273"
  for (const [k, v] of Object.entries(headers)) {
    if (k === "Host") host = v
    else h.set(k, v)
  }
  return Effect.runPromise(
    web.handle({ method, url: target, host, headers: h, ...(body !== undefined ? { body } : {}) })
  ).then(read)
}

/** A multipart upload from the app's own page, with a CSRF token. */
export const upload = (web: WebUI, path: string, body: Uint8Array, ctype: string): Promise<Answer> => {
  const h: Record<string, string> = {
    "Content-Type": ctype,
    "HX-Request": "true",
    "X-Localbase-Ui": "1",
    "Sec-Fetch-Site": "same-origin"
  }
  const hh = new Headers()
  withCSRF(web.ui, hh)
  hh.forEach((v, k) => (h[k] = v))
  return send(web, "POST", path, h, body)
}

/** Go's multipart.Writer in a test: fields, then files. */
export const multipartForm = (
  fields: Array<[string, string]>,
  files: Array<[string, string, Uint8Array]> = []
): { body: Uint8Array; ctype: string } => {
  const boundary = "testboundary0123456789"
  const enc = new TextEncoder()
  const parts: Array<Uint8Array> = []
  for (const [name, value] of fields) {
    parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`))
  }
  for (const [name, filename, data] of files) {
    parts.push(
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`
      )
    )
    parts.push(data)
    parts.push(enc.encode("\r\n"))
  }
  parts.push(enc.encode(`--${boundary}--\r\n`))
  const body = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let off = 0
  for (const p of parts) {
    body.set(p, off)
    off += p.length
  }
  return { body, ctype: "multipart/form-data; boundary=" + boundary }
}
