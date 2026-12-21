// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Smaller gateway_test.go companions: batch_overflow_test.go, embeddings_refusal_test.go,
 * noauth_principal_test.go, serve_requestid_test.go, instance_token_test.go, model_context_test.go,
 * model_route_permission_test.go, error_attrs_test.go, overrides_test.go, emergency_test.go,
 * fresh_root_test.go, stream_char_test.go and runs_e2e_test.go.
 */
import { expect, test } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { HttpServerRequest } from "effect/http"
import * as fs from "node:fs"
import { join } from "node:path"
import { type BrowserAccess, registration } from "../../../src/auth/access.ts"
import { PERMISSIONS } from "../../../src/auth/auth.ts"
import { Browser, SESSION_COOKIE } from "../../../src/auth/browser.ts"
import { createSession } from "../../../src/auth/users.ts"
import { INNER_ORIGIN } from "../../../src/gateway/server.ts"
import { lockScoped } from "../../../src/root/lock.ts"
import { PressureMonitor } from "../../../src/runtime/pressure.ts"
import { IdleRecovery } from "../../../src/runtime/recovery.ts"
import { GIB } from "../../../src/memory/estimate.ts"
import { StepHost } from "../../runtime/llmtest.ts"
import {
  CHAT_MODEL,
  chatBody,
  DECISION_MODEL,
  EMBEDDING_MODEL,
  type Gateway,
  newGateway,
  raw,
  waitFor
} from "../gatewaytest.ts"
import { newMatrix } from "./matrix.ts"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface ErrorBody {
  readonly error?: {
    readonly message?: string
    readonly type?: string
    readonly code?: string
    readonly param?: string
  }
}

const post = async (g: Gateway, path: string, body: string) => {
  const res = await g.fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body })
  const text = await res.text()
  let e: ErrorBody = {}
  try {
    e = JSON.parse(text) as ErrorBody
  } catch {
    // the status is what is checked
  }
  return { status: res.status, body: text, error: e.error }
}

// An input over llama-server's physical batch size is the client's to fix: 400
// context_length_exceeded with the limit in words, not llama's raw 500 (DESIGN §13.6 item 7).
test("a batch overflow is a 400", async () => {
  const g = await newGateway({ fake: true, noAuth: true, host: new StepHost(50) })
  const q = `"questions":{"ok":{"type":"noul","instructions":"Is this a test?"}}`
  const cases: ReadonlyArray<readonly [string, string, string, string, string]> = [
    [
      "decision",
      "/v1/systemone",
      `{"model":"${DECISION_MODEL}","state":"fake:batch",${q}}`,
      "state",
      "The input is about 27,634 tokens, but this decision model accepts up to 8,192."
    ],
    [
      "embeddings",
      "/v1/embeddings",
      `{"model":"${EMBEDDING_MODEL}","input":"fake:batch"}`,
      "input",
      "The input is about 27,634 tokens, but this embedding model accepts up to 8,192."
    ],
    [
      "chat",
      "/v1/chat/completions",
      `{"model":"${CHAT_MODEL}","messages":[{"role":"user","content":"fake:batch"}]}`,
      "messages",
      "The input is about 27,634 tokens, but this model accepts up to 8,192."
    ],
    [
      "chat stream",
      "/v1/chat/completions",
      `{"model":"${CHAT_MODEL}","stream":true,"messages":[{"role":"user","content":"fake:batch"}]}`,
      "messages",
      "The input is about 27,634 tokens, but this model accepts up to 8,192."
    ],
    [
      "decision, no numbers",
      "/v1/systemone",
      `{"model":"${DECISION_MODEL}","state":"fake:batch-plain",${q}}`,
      "state",
      "The input is larger than this decision model accepts at once. Shorten it and try again."
    ]
  ]
  for (const [name, path, body, param, message] of cases) {
    const r = await post(g, path, body)
    expect([name, r.status, r.error?.type, r.error?.code, r.error?.param, r.error?.message]).toEqual([
      name,
      400,
      "invalid_request_error",
      "context_length_exceeded",
      param,
      message
    ])
  }
  // An empty messages list is the client's mistake too, not llama-server's 500 (item 8).
  const r = await post(g, "/v1/chat/completions", `{"model":"${CHAT_MODEL}","messages":[]}`)
  expect([r.status, r.error?.type, r.error?.code, r.error?.param]).toEqual([
    400,
    "invalid_request_error",
    "validation_failed",
    "messages"
  ])
})

// A chat model cannot produce embeddings. The gateway answers first, in the caller's terms, without
// starting anything.
test("embeddings on a chat model are refused clearly", async () => {
  const g = await newGateway({ fake: true, noAuth: true })
  const r = await post(g, "/v1/embeddings", `{"model":"${CHAT_MODEL}","input":"hello"}`)
  expect([r.status, r.error?.code]).toEqual([400, "unsupported_model_capability"])
  for (const want of [CHAT_MODEL, "chat model", "embedding model", "/v1/models"]) expect(r.body).toContain(want)
  for (const bad of ["--embeddings", "Pooling"]) expect(r.body).not.toContain(bad)
  expect(g.llm.running().modelId).toBe("")
  const ok = await post(g, "/v1/embeddings", `{"model":"${EMBEDDING_MODEL}","input":"hello"}`)
  expect([ok.status, ok.body]).toEqual([200, ok.body])
})

// Under --no-auth both principals hold every permission: the gateway's, for an API caller with no
// credential, and the browser layer's, for the page.
test("no-auth principals hold every permission", async () => {
  const g = await newGateway({ noAuth: true })
  const req = HttpServerRequest.fromWeb(new Request(INNER_ORIGIN + "/v1/models"))
  const p = await Effect.runPromise(Effect.provideService(g.server.principal, HttpServerRequest.HttpServerRequest, req))
  expect(p.permissions).toEqual(PERMISSIONS)
  const res = await g.fetch("/app/session")
  const session = (await res.json()) as { authenticated?: boolean; permissions?: ReadonlyArray<string> }
  expect([res.status, session.authenticated, session.permissions]).toEqual([200, true, PERMISSIONS])
})

const REQUEST_ID = /^lbreq_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

// Every answer carries X-Localbase-Request-Id: a normal answer, the refusals made before any route
// runs (OPTIONS, and --no-auth's), and a panic's 503.
test("every answer carries its request id", async () => {
  const g = await newGateway({ noAuth: true })
  g.server.mux.handle("/test/panic-for-id", Effect.die(new Error("boom")))
  for (const [name, method, path, host, status] of [
    ["an answer", "GET", "/v1/models", "", 200],
    ["OPTIONS refused before any route", "OPTIONS", "/v1/models", "", 403],
    ["--no-auth refusing a foreign Host", "GET", "/v1/models", "localbase.example.org", 403],
    ["a panic's 503", "GET", "/test/panic-for-id", "", 503]
  ] as const) {
    const r = await raw(g.listening.port, method, path, {}, "", host === "" ? undefined : host)
    const id = r.headers.get("x-localbase-request-id") ?? ""
    expect([name, r.status, REQUEST_ID.test(id)]).toEqual([name, status, true])
  }
})

/** Every .ts file under dir. */
const sources = (dir: string): Array<string> =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name)
    return e.isDirectory() ? sources(p) : e.name.endsWith(".ts") ? [p] : []
  })

// The token is a secret compared with one a caller sends, in constant time: every route goes
// through instanceTokenMatches, and none compares it itself.
test("no route compares the instance token itself", () => {
  const direct = /[!=]==? *[a-zA-Z.?]*instanceToken\b|\binstanceToken *[!=]==?(?!=) *[^" ]/g
  const problems: Array<string> = []
  for (const name of sources(join(import.meta.dir, "../../../src/gateway"))) {
    const text = fs.readFileSync(name, "utf8")
    for (const m of text.matchAll(direct)) problems.push(`${name} compares it directly: ${m[0]}`)
  }
  expect(problems).toEqual([])
})

// connect asks the running gateway for a model's context: the figure /v1/models gives, to the
// instance token only, and nothing for a model with no plan (model_context_test.go).
test("the model context is behind the token", async () => {
  const g = await newGateway({ fake: true })
  const scope = await Effect.runPromise(Scope.make())
  try {
    await Effect.runPromise(lockScoped(g.root, "127.0.0.1", 1).pipe(Scope.provide(scope)))
    const get = async (token: string, model: string) => {
      const res = await g.fetch("/_localbase/model-context?model=" + encodeURIComponent(model), {
        headers: token === "" ? {} : { "X-Localbase-Instance-Token": token }
      })
      const text = await res.text()
      let body: Record<string, unknown> | undefined
      try {
        body = JSON.parse(text) as Record<string, unknown>
      } catch {
        body = undefined
      }
      return { status: res.status, body }
    }
    const plan = await Effect.runPromise(g.llm.plan(CHAT_MODEL))
    const effective = plan.budget.effective_context
    expect(effective).toBeGreaterThan(0)
    const token = g.root.instance?.instanceToken ?? ""
    const ok = await get(token, CHAT_MODEL)
    expect([ok.status, ok.body?.["contextLength"]]).toEqual([200, effective])
    const without = await get("", CHAT_MODEL)
    expect([without.status, without.body]).toEqual([404, undefined])
    expect((await get(token, "no-such-model")).status).toBe(404)
    expect((await get(token, "")).status).toBe(404)
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void))
  }
})

// Changing a model's placement or unloading it takes models:manage and nothing else; reading its
// placement takes models:read (model_route_permission_test.go).
test("model routes ask for their own permission", async () => {
  const m = await newMatrix()
  const key = async (scope: string) => ({
    Authorization: "Bearer " + (await m.g.key(scope)),
    "Content-Type": "application/json"
  })
  const reader = await key("models:read")
  const manager = await key("models:manage")
  const placement = `/_localbase/models/${CHAT_MODEL}/placement`
  const unload = `/_localbase/models/${CHAT_MODEL}/unload`
  for (const [name, method, path, body, allowed, answer, refused] of [
    ["reading a placement", "GET", placement, "", reader, 200, manager],
    ["changing a placement", "PUT", placement, "{}", manager, 200, reader],
    ["resetting a placement", "DELETE", placement, "", manager, 200, reader],
    ["unloading", "POST", unload, "", manager, 404, reader] // nothing is loaded
  ] as const) {
    const no = await m.raw(method, path, "", refused, body)
    expect([name, "refused", no.status]).toEqual([name, "refused", 403])
    const yes = await m.raw(method, path, "", allowed, body)
    expect([name, "allowed", yes.status, yes.body]).toEqual([name, "allowed", answer, yes.body])
  }
})

// 4xx and 5xx http.request logs name the error envelope's type and code, never its message
// (error_attrs_test.go).
test("http.request logs name the error kind", async () => {
  const g = await newGateway({ fake: true, noAuth: true, host: new StepHost(50) })
  await post(
    g,
    "/v1/systemone",
    `{"model":"${DECISION_MODEL}","state":"fake:batch","questions":{"ok":{"type":"noul"}}}`
  )
  await post(g, "/v1/chat/completions", `{"model":"${CHAT_MODEL}","messages":[]}`)
  await post(g, "/v1/chat/completions", `{"model":"${CHAT_MODEL}","messages":[{"role":"user","content":"hi"}]}`)
  const want: Record<string, readonly [string, string]> = {
    "POST /v1/systemone -> 400": ["invalid_request_error", "context_length_exceeded"],
    "POST /v1/chat/completions -> 400": ["invalid_request_error", "validation_failed"]
  }
  const seen = new Set<string>()
  for (const e of g.logs.events("http.request")) {
    const line = JSON.stringify(e)
    expect(line.includes("27,634") || line.includes("Too small")).toBe(false)
    const w = want[e.message]
    if (w !== undefined) {
      seen.add(e.message)
      expect([e.message, e.ann["error_type"], e.ann["error_code"]]).toEqual([e.message, ...w])
    }
    if (e.message === "POST /v1/chat/completions -> 200") {
      expect([e.ann["error_type"], e.ann["error_code"]]).toEqual([undefined, undefined])
    }
  }
  expect([...seen].sort()).toEqual(Object.keys(want).sort())
})

// A management change through the gateway keeps the running overrides: they reach what is published
// to the runtimes and are never saved (overrides_test.go).
test("a management change through the gateway keeps the overrides", async () => {
  const override = "override-token" // a field the fake LLM doesn't use
  const g = await newGateway({
    fake: true,
    noAuth: true,
    overrides: (c) => {
      c.hfToken = override
    }
  })
  const got = await post(g, "/_localbase/model-management", `{"modelId":"${CHAT_MODEL}","action":"activate"}`)
  expect([got.status, got.body]).toEqual([200, got.body])
  expect(g.llm.config().hfToken).toBe(override)
  const saved = await Effect.runPromise(g.store.loadConfig())
  expect(saved.hfToken).not.toBe(override)
})

/**
 * emergencyGateway: a gateway whose host turns critical on demand, which stops the LLM runtime
 * mid-request through the pressure monitor.
 */
const emergencyGateway = async () => {
  const host = new StepHost(50)
  const g = await newGateway({ fake: true, noAuth: true, host })
  const recovery = new IdleRecovery(g.memory)
  recovery.add(g.llm)
  const monitor = new PressureMonitor(g.memory, recovery)
  const critical = async () => {
    host.avail = 5 * GIB
    await Effect.runPromise(monitor.poll.pipe(Effect.provide(g.logs.layer)))
  }
  return { g, critical }
}

const waitRunning = async (g: Gateway) => {
  expect(await waitFor(10_000, () => g.llm.running().modelId !== "")).toBe(true)
}

// A request whose runtime is stopped because memory turned critical gets a clean 503
// service_unavailable with Retry-After, not a truncated 200 or a 502 (emergency_test.go).
test("an emergency stop answers 503", async () => {
  process.env["FAKE_DELAY_MS"] = "2000" // the completion is in flight for 2 s
  try {
    const { g, critical } = await emergencyGateway()
    const done = g
      .fetch("/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: `{"model":"${CHAT_MODEL}","messages":[{"role":"user","content":"hi"}]}`
      })
      .then(async (r) => ({ status: r.status, retry: r.headers.get("retry-after"), body: await r.text() }))
    await waitRunning(g)
    await sleep(300)
    await critical()
    const started = Date.now()
    const r = await done
    expect(Date.now() - started).toBeLessThan(10_000)
    expect([r.status, r.retry, r.body]).toEqual([
      503,
      "5",
      expect.stringContaining("Inference service is currently restarting or unavailable")
    ])
    expect(r.body).toContain(`"service_unavailable"`)
  } finally {
    delete process.env["FAKE_DELAY_MS"]
  }
}, 30_000)

// A stream whose runtime is stopped because memory turned critical ends promptly with a
// service_unavailable error event after the events already sent.
test("an emergency stop ends a stream", async () => {
  const { g, critical } = await emergencyGateway()
  const words = "word ".repeat(500).trim() // 10 ms per word: 5 s
  const res = await g.fetch("/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: CHAT_MODEL,
      stream: true,
      messages: [{ role: "user", content: "fake:reply " + words }]
    })
  })
  expect(res.status).toBe(200)
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buffered = ""
  const lines: Array<string> = []
  const next = async (): Promise<boolean> => {
    const r = await reader.read()
    if (r.done) return false
    buffered += decoder.decode(r.value, { stream: true })
    const parts = buffered.split("\n")
    buffered = parts.pop() ?? ""
    for (const l of parts) if (l.startsWith("data: ")) lines.push(l)
    return true
  }
  while (lines.length === 0 && (await next()));
  expect(lines[0]).toContain("chat.completion.chunk")
  await waitRunning(g)
  await critical()
  const started = Date.now()
  while (await next()) {
    if (Date.now() - started > 10_000) throw new Error("the interrupted stream hung")
  }
  expect(lines.some((l) => l.includes("[DONE]"))).toBe(false)
  const last = lines.at(-1) ?? ""
  expect(last).toContain(`"code":"service_unavailable"`)
  expect(last).toContain(`"type":"api_error"`)
}, 30_000)

// A configured default is not held until a request starts loading it, and it is held while it loads,
// before the runtime is up: an install must not race a load (fresh_root_test.go).
test("held models", async () => {
  process.env["FAKE_STARTUP_MS"] = "800"
  try {
    const g = await newGateway({ fake: true, noAuth: true })
    expect(g.llm.loadedOrLoading()).toEqual([])
    expect(g.llm.snapshot().modelId).not.toBe("")
    const done = post(g, "/v1/chat/completions", chatBody("hi"))
    expect(await waitFor(5000, () => g.llm.loadedOrLoading().length > 0)).toBe(true)
    expect(g.llm.running().modelId).toBe("") // the startup delay applies
    expect(g.llm.loadedOrLoading()).toContain(CHAT_MODEL)
    const r = await done
    expect([r.status, r.body]).toEqual([200, r.body])
    expect(g.llm.loadedOrLoading()).toContain(CHAT_MODEL)
  } finally {
    delete process.env["FAKE_STARTUP_MS"]
  }
})

// Only a run's event stream gets the no-marker rule, only for GET: the wiring around
// sameOriginStream, which an EventSource relies on (stream_char_test.go).
test("the run event stream rule", async () => {
  const origin = "https://lb.example.com"
  const name = "lb.example.com"
  const access: BrowserAccess = {
    origin,
    permissions: [...PERMISSIONS],
    provider: {
      kind: "direct",
      teamDomain: "",
      audience: "",
      registrations: [
        registration({
          kind: "oidc",
          id: "idp",
          name: "IdP",
          issuer: "https://idp.example.com",
          clientId: "cid",
          clientAuthentication: { kind: "none", clientSecret: "" }
        })
      ]
    }
  }
  const g = await newGateway({
    configure: async ({ root, store }) => ({ browser: new Browser(store, root.dir, access) })
  })
  const token = await Effect.runPromise(
    createSession(g.store, "owner", { issuer: "https://idp.example.com", subject: "u", verifiedEmail: "" })
  )
  const send = async (method: string, path: string, set: Record<string, string> = {}) =>
    (await raw(g.listening.port, method, path, { Cookie: `${SESSION_COOKIE}=${token}`, ...set }, "", name)).status
  const events = "/app/api/_localbase/runs/run_missing/events"
  // Past the browser guard, at the route: an unknown run. No marker needed.
  expect(await send("GET", events)).toBe(404)
  for (const [label, method, path, set] of [
    ["cross-site stream", "GET", events, { "Sec-Fetch-Site": "cross-site" }],
    ["another origin's stream", "GET", events, { Origin: "https://attacker.example" }],
    ["another route, no marker", "GET", "/app/api/_localbase/runs/run_missing", {}],
    ["list, no marker", "GET", "/app/api/_localbase/runs", {}],
    ["a POST to it", "POST", events, { Origin: origin }],
    ["a create path named alike", "GET", "/app/api/_localbase/runs/v1/events", {}]
  ] as const) {
    expect([label, await send(method, path, set)]).toEqual([label, 403])
  }
})

// A run whose body can't fit in what runs may hold together is refused in the documented shape: a
// run that has already failed, its reason, and the error a page shows (runs_e2e_test.go).
test("a run refused for memory, end to end", async () => {
  const g = await newGateway({ fake: true, runsMemoryLimit: 1 }) // no body fits
  const key = await g.key(...PERMISSIONS)
  const res = await g.fetch("/_localbase/runs/v1/chat/completions", {
    method: "POST",
    token: key,
    headers: { "Content-Type": "application/json" },
    body: chatBody("hi")
  })
  const text = await res.text()
  expect([res.status, text]).toEqual([202, text])
  const run = JSON.parse(text) as { status?: string; reason?: string; error?: { code?: string } }
  expect([run.status, run.reason, run.error?.code]).toEqual(["failed", "memory_limit", "runs_memory_full"])
})

// A gateway stopped the way serve stops it, stopRuns and then close, ends; and close may be called
// again (lifecycle_test.go). The janitor itself is a fiber of the gateway's scope, so it can't
// outlive it: Go's goroutine check has nothing to find here.
test("stopRuns then close, and close again", async () => {
  const g = await newGateway({ noAuth: true })
  const started = Date.now()
  await Effect.runPromise(g.server.stopRuns(0))
  await Effect.runPromise(g.server.close())
  await Effect.runPromise(g.server.close())
  expect(Date.now() - started).toBeLessThan(2000)
})
