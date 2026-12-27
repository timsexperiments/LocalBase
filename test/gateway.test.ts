// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** End to end: the real CLI in a subprocess, a prepared root, and a fake llama-server as the backend. */
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { cleanupStack, MODEL, newKey, OTHER_MODEL } from "./fixture.ts"
import { type Gateway, startGateway } from "./gatewayrun/cli.ts"

setDefaultTimeout(60_000)

const undo = cleanupStack()
afterEach(undo.run)

const codeOf = async (r: Response) => ((await r.json()) as { error: { code: string } }).error.code
const refusal = async (r: Response) => [r.status, r.headers.get("retry-after"), await codeOf(r)]
const answerOf = async (r: Response) => {
  const { model, choices } = (await r.json()) as { model: string; choices: Array<{ message: { content: string } }> }
  return { model, content: choices[0]?.message.content }
}
const backends = (g: Gateway) => readdirSync(join(g.root, "runtime", "backends"))
const alive = (pid: unknown) => Bun.spawnSync(["kill", "-0", String(pid)], { stderr: "ignore" }).exitCode === 0

describe("a key", () => {
  const whole = cleanupStack()
  afterAll(whole.run)
  const keys = { valid: newKey(), revoked: newKey(), expired: newKey(), modelsOnly: newKey(), environment: newKey() }
  let g: Gateway
  beforeAll(async () => {
    g = await startGateway(whole, {
      keys: [
        { raw: keys.valid },
        { raw: keys.revoked, revokedAt: new Date().toISOString() },
        { raw: keys.expired, expiresAt: new Date(Date.now() - 1000).toISOString() },
        { raw: keys.modelsOnly, scopes: ["models:read"] }
      ],
      env: { LOCALBASE_API_KEY: keys.environment }
    })
  })

  test.each<[string, Record<string, string>, number]>([
    ["as a bearer", { authorization: `Bearer ${keys.valid}` }, 200],
    ["as x-api-key", { "x-api-key": keys.valid }, 200],
    ["from the environment", { authorization: `bearer   ${keys.environment}` }, 200],
    ["that's missing", {}, 401],
    ["nobody made", { authorization: `Bearer ${newKey()}` }, 401],
    ["that was revoked", { authorization: `Bearer ${keys.revoked}` }, 401],
    ["that expired", { authorization: `Bearer ${keys.expired}` }, 401],
    ["sent by another site's page", { authorization: `Bearer ${keys.valid}`, origin: "http://example.com" }, 401],
    ["sent across sites", { authorization: `Bearer ${keys.valid}`, "sec-fetch-site": "cross-site" }, 401]
  ])("%s", async (_, headers, status) => {
    const r = await fetch(`${g.url}/v1/models`, { headers })
    expect(r.status).toBe(status)
    expect(r.headers.get("x-localbase-request-id")).toMatch(/^lbreq_[0-9a-f-]{36}$/)
    expect(r.headers.get("www-authenticate")).toBe(status === 401 ? "Bearer" : null)
    if (status === 401) expect(await codeOf(r)).toBe("invalid_api_key")
  })

  test("without the permission is told so", async () => {
    expect(await refusal(await g.chat("hi", { key: keys.modelsOnly }))).toEqual([403, null, "insufficient_permissions"])
  })
})

test("without authentication only this machine's own requests are served", async () => {
  const g = await startGateway(undo, { args: ["--no-auth"] })
  expect((await fetch(`${g.url}/v1/models`)).status).toBe(200)
  const forwarded = await fetch(`${g.url}/v1/models`, { headers: { "x-forwarded-for": "10.0.0.1" } })
  expect(await refusal(forwarded)).toEqual([403, null, "no_auth_request_refused"])
})

describe("a chat, one at a time with one waiting", () => {
  const whole = cleanupStack()
  afterAll(whole.run)
  let g: Gateway
  beforeAll(async () => {
    g = await startGateway(whole, {
      parallel: "1",
      selected: [MODEL, OTHER_MODEL],
      args: ["--inference-queue-capacity", "1"]
    })
  })
  const stream = { stream: true }

  test("is answered under the model's public name, with a bound on its length", async () => {
    const r = await g.chat("hi")
    expect(r.headers.get("server-timing")).toMatch(/^queue;dur=\d+\.\d\d/)
    expect(await answerOf(r)).toEqual({ model: MODEL, content: expect.stringContaining("(max_tokens=4096)") })
  })

  test("is streamed, its reasoning under one name, to the end", async () => {
    const r = await g.chat("fake:reasoning", { body: stream })
    expect(r.headers.get("content-type")).toStartWith("text/event-stream")
    const text = await r.text()
    expect(text).toContain('"reasoning":"hm"')
    expect(text).not.toContain("reasoning_content")
    expect(text.trimEnd()).toEndWith("data: [DONE]")
  })

  test("that's too long for the context says so", async () => {
    expect(await refusal(await g.chat("fake:context"))).toEqual([400, null, "context_length_exceeded"])
  })

  test("waits its turn, and is turned away when one waits already", async () => {
    const running = g.chat("fake:slow 20", { body: stream }).then((r) => r.text())
    await Bun.sleep(150)
    const waiting = g.chat("hi")
    await Bun.sleep(100)
    expect(await refusal(await g.chat("hi"))).toEqual([429, "1", "inference_queue_full"])
    expect(await running).toContain("[DONE]")
    expect((await waiting).status).toBe(200)
  })

  test("gives its place back when its client goes away, running or waiting", async () => {
    const running = new AbortController()
    const waiting = new AbortController()
    const stalled = await g.chat("fake:stall", { body: stream, signal: running.signal })
    const queued = g.chat("hi", { signal: waiting.signal }).catch(() => "gave up")
    await Bun.sleep(100)
    waiting.abort()
    expect(await queued).toBe("gave up")
    await Bun.sleep(100)
    const next = g.chat("hi")
    await Bun.sleep(100)
    running.abort()
    await stalled.text().catch(() => "")
    expect((await next).status).toBe(200)
  })

  test("that crashes the backend is a 503, and the next one starts it again", async () => {
    const crashed = backends(g)
    expect((await g.chat("fake:die")).status).toBe(503)
    expect(await answerOf(await g.chat("fake:reply back"))).toMatchObject({ content: "back" })
    expect(backends(g)).not.toEqual(crashed)
  })

  test("with another model replaces the backend", async () => {
    expect(await answerOf(await g.chat("hi", { body: { model: OTHER_MODEL } }))).toEqual({
      model: OTHER_MODEL,
      content: expect.stringContaining("Qwen3.8-27B-Q4_K_M.gguf")
    })
    expect(g.output()).toContain(`"reason":"switch"`)
  })
})

describe("a model", () => {
  const MISSING = "qwen3.6-35b-a3b-iq4_nl_xl"
  const selected = [MODEL, OTHER_MODEL, MISSING]

  test("that isn't installed is asked about, not fetched", async () => {
    const g = await startGateway(undo, { selected })
    expect(await refusal(await g.chat("hi", { body: { model: MISSING } }))).toEqual([
      409,
      null,
      "model_install_consent_required"
    ])
  })

  test.each([
    ["has no room now may be tried again", { capacity: 64, available: 1 }, [503, "5", "insufficient_memory"]],
    ["never fits may not", { capacity: 2, available: 1 }, [422, null, "model_too_large"]]
  ])("that %s, and isn't started", async (_, memory, want) => {
    const g = await startGateway(undo, { memory })
    expect(await refusal(await g.chat("hi"))).toEqual(want)
    expect(g.events("runtime.starting")).toEqual([])
  })

  test("there's no room to switch to leaves the one that runs", async () => {
    const g = await startGateway(undo, { selected, memory: { capacity: 64, available: 12 } })
    expect((await g.chat("hi")).status).toBe(200)
    const running = backends(g)
    expect(await refusal(await g.chat("hi", { body: { model: OTHER_MODEL } }))).toEqual([
      503,
      "5",
      "insufficient_memory"
    ])
    expect((await g.chat("hi")).status).toBe(200)
    expect(backends(g)).toEqual(running)
  }, 30_000)

  test("that fails to start brings the one before it back", async () => {
    const g = await startGateway(undo, { selected, env: { GGML_FAKE_FAIL_MODEL: "Qwen3.8-27B" } })
    expect((await g.chat("hi")).status).toBe(200)
    expect((await g.chat("hi", { body: { model: OTHER_MODEL } })).status).toBe(503)
    expect(g.output()).toContain("runtime.switch-rollback")
    const FIRST_FAILED_RESTORED = 3
    expect(g.events("runtime.starting").length).toBe(FIRST_FAILED_RESTORED)
    expect((await g.chat("hi")).status).toBe(200)
    expect(g.events("runtime.starting").length).toBe(FIRST_FAILED_RESTORED)
  }, 30_000)
})

test("a second gateway on a root is refused, and leaves the first one's backend running", async () => {
  const g = await startGateway(undo)
  expect((await g.chat("hi")).status).toBe(200)
  const running = backends(g)
  const second = await g.another()
  expect(await second.proc.exited).not.toBe(0)
  expect(second.output()).toContain(`another LocalBase gateway (pid ${g.proc.pid}) is serving`)
  expect(backends(g)).toEqual(running)
  expect((await g.chat("still here")).status).toBe(200)
}, 30_000)

test("a stop ends the backend, writes what was counted and lets the root go", async () => {
  const g = await startGateway(undo)
  expect((await g.chat("hi")).status).toBe(200)
  const [record] = backends(g)
  const pid = /^llm-(\d+)\.json$/.exec(record ?? "")?.[1]
  expect(alive(pid)).toBe(true)
  expect(await g.stop()).toBe(0)
  expect([alive(pid), backends(g), existsSync(join(g.root, "runtime", "gateway.lock"))]).toEqual([false, [], false])
  expect(g.query("SELECT SUM(requests) AS requests FROM usage_hourly")).toEqual({ requests: 1 })
  expect(g.events("gateway.stopping")[0]?.message).toBe("Shutting down on terminated.")
  expect(g.events("audit.local-login-issued").length).toBe(1)
})
