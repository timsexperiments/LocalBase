// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * harness_test.go: a Handler alone on a scratch root, with the built-in catalog and a real LLM
 * manager that is never started. What the tests check is what the Handler writes and publishes.
 */
import { afterAll } from "bun:test"
import { Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import type { ChildProcessSpawner } from "effect/process"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ANONYMOUS, PERMISSIONS, type Principal } from "../../../../src/auth/auth.ts"
import type { Catalog } from "../../../../src/catalog/catalog.ts"
import { Handler, type Options } from "../../../../src/gateway/admin/models/handler.ts"
import * as R from "../../../../src/root/root.ts"
import { LLM, llmDeps } from "../../../../src/runtime/llm.ts"
import { type Config, emptyConfig } from "../../../../src/store/config.ts"
import * as Store from "../../../../src/store/store.ts"
import { catalog, controller, StepHost, run } from "../../../runtime/llmtest.ts"

/** gatewaytest.ChatModel. */
export const CHAT_MODEL = "qwen3.5-9b-q4_k_m"
export const OTHER_CHAT_MODEL = "qwen3.5-4b-q4_k_m"

const dirs: Array<string> = []
const cleanups: Array<() => Promise<void>> = []
afterAll(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }))
})

export const ADMIN: Principal = { kind: "api-key", id: "k1", name: "admin", permissions: [...PERMISSIONS] }
export const READER: Principal = { kind: "api-key", id: "k2", name: "reader", permissions: ["models:read"] }

export interface Harness {
  readonly h: Handler
  readonly root: R.Root
  readonly store: Store.Store
  readonly cat: Catalog
  readonly llm: LLM
  /** The caller the next request is from. */
  caller: Principal
  /** Whether the next request is this machine's CLI. */
  localCli: boolean
  readonly overrides: ((c: Config) => void) | undefined
}

/** newModelsHarness: a Handler on a scratch root, configured with the chat model active and selected. */
export const newModelsHarness = async (
  overrides?: (c: Config) => void,
  extra: Partial<Options> = {}
): Promise<Harness> => {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-admin-models-")))
  dirs.push(dir)
  const root = await Effect.runPromise(R.init(dir))
  const store = await Effect.runPromise(Store.open(root.db))
  const cat = await catalog()
  // A configured root, as the gateway's tests have: the LLM is never started, so its port is unused.
  const cfg: Config = {
    ...emptyConfig(),
    host: "127.0.0.1",
    port: 25499,
    ctxSize: 8192,
    ctxMode: "auto",
    parallel: "1",
    active: { llm: CHAT_MODEL },
    selected: { llm: [CHAT_MODEL] },
    root: root.dir,
    gatewayHost: "127.0.0.1",
    sttHost: "127.0.0.1"
  }
  await Effect.runPromise(store.saveConfig(cfg))
  const memory = controller(new StepHost(50))
  const llm = await run(
    LLM.make(
      llmDeps({ root: root.dir, modelsDir: root.modelsDir("llm"), store, catalog: cat, memory, memoryGB: 64 }),
      cfg
    )
  )
  const harness: { -readonly [K in keyof Harness]: Harness[K] } = {
    h: undefined as unknown as Handler, // set below, once the handler is made
    root,
    store,
    cat,
    llm,
    caller: ADMIN,
    localCli: false,
    overrides
  }
  harness.h = await Effect.runPromise(
    Handler.make({
      store,
      root,
      catalog: cat,
      memory,
      memoryGb: 64,
      runtimes: { llm },
      overrides,
      caller: Effect.sync(() => harness.caller),
      localCli: Effect.sync(() => harness.localCli),
      ...extra
    })
  )
  cleanups.push(async () => {
    await Effect.runPromise(harness.h.stopManagement(0))
    await Effect.runPromise(llm.close())
    await Effect.runPromise(store.close)
  })
  return harness
}

export const anonymous = ANONYMOUS

/** A request's answer: status, headers and body. */
export interface Answer {
  readonly status: number
  readonly headers: Headers
  readonly text: string
  readonly json: unknown
}

/** Runs a route with a request built from method, path and body. */
export const call = async (
  route: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    never,
    HttpServerRequest.HttpServerRequest | ChildProcessSpawner.ChildProcessSpawner
  >,
  method: string,
  path: string,
  body?: string,
  headers: Record<string, string> = {}
): Promise<Answer> => {
  const init: RequestInit = { method, headers }
  if (body !== undefined) init.body = body
  const req = HttpServerRequest.fromWeb(new Request("http://127.0.0.1" + path, init))
  const resp = await run(Effect.provideService(route, HttpServerRequest.HttpServerRequest, req))
  const web = HttpServerResponse.toWeb(resp)
  const text = await web.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: web.status, headers: web.headers, text, json }
}

/** Writes a model's artifacts at their expected sizes as sparse files: an installed model. */
export const installSparse = (h: Harness, id: string) => {
  const spec = h.cat.byId(id)!
  const dir = h.root.modelsDir(spec.kind)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const a of spec.artifacts) {
    const path = join(dir, a.filename)
    fs.writeFileSync(path, "")
    fs.truncateSync(path, a.expectedSizeBytes)
  }
}

/** The value at a path of dot-separated keys and indexes in a decoded JSON value. */
export const at = (v: unknown, path: string): unknown => {
  let cur = v
  for (const k of path.split(".")) {
    if (typeof cur !== "object" || cur === null) return undefined
    cur = (cur as Record<string, unknown>)[k] // a decoded object or array
  }
  return cur
}
