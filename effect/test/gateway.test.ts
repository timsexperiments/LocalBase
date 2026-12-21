// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * End to end: the real CLI in a subprocess, a root with the Go schema, and
 * the Go fake llama-server as the backend.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { ensureFakeBackend, makeRoot, MODEL, newKey, OTHER_MODEL, ports } from "./fixture.ts"

const MAIN = join(import.meta.dir, "../src/main.ts")

interface Gateway {
  readonly url: string
  readonly proc: Bun.Subprocess
  readonly output: () => string
  readonly stop: () => Promise<number>
}

const start = async (
  root: string,
  args: ReadonlyArray<string> = [],
  env: Record<string, string> = {}
): Promise<Gateway> => {
  const p = ports()
  let output = ""
  const proc = Bun.spawn(
    ["bun", MAIN, "serve", "--root", root, "--port", String(p.gateway), "--llm-port", String(p.llm), ...args],
    {
      env: {
        ...process.env,
        LOCALBASE_DEVICE_ID: "fixture-device",
        LOCALBASE_LLAMA_SERVER: ensureFakeBackend(),
        ...env
      },
      stdout: "pipe",
      stderr: "pipe"
    }
  )
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) output += new TextDecoder().decode(chunk)
  }
  void collect(proc.stdout)
  void collect(proc.stderr)
  const url = `http://127.0.0.1:${p.gateway}`
  for (let i = 0; i < 100; i++) {
    const ok = await fetch(`${url}/health`).then(
      (r) => r.ok,
      () => false
    )
    if (ok) break
    await Bun.sleep(50)
  }
  return {
    url,
    proc,
    output: () => output,
    stop: async () => {
      proc.kill("SIGTERM")
      return await proc.exited
    }
  }
}

const chat = (
  g: Gateway,
  key: string | undefined,
  body: object,
  headers: Record<string, string> = {},
  signal?: AbortSignal
) =>
  fetch(`${g.url}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...headers
    },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {})
  })

// Response bodies in assertions; their shape is what the tests check.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (r: Response): Promise<any> => r.json()

const ask = (content: string, extra: object = {}) => ({
  model: MODEL,
  messages: [{ role: "user", content }],
  ...extra
})

const backendPids = () =>
  Bun.spawnSync(["pgrep", "-f", "fakebackend"]).stdout.toString().trim().split("\n").filter(Boolean)

describe("auth", () => {
  const valid = newKey()
  const revoked = newKey()
  const expired = newKey()
  const modelsOnly = newKey()
  const envKey = newKey()
  let root: ReturnType<typeof makeRoot>
  let g: Gateway

  beforeAll(async () => {
    root = makeRoot({
      keys: [
        { raw: valid },
        { raw: revoked, revokedAt: new Date().toISOString() },
        { raw: expired, expiresAt: new Date(Date.now() - 1000).toISOString() },
        { raw: modelsOnly, scopes: ["models:read"] }
      ]
    })
    g = await start(root.root, [], { LOCALBASE_API_KEY: envKey })
  })
  afterAll(async () => {
    await g.stop()
    root.cleanup()
  })

  const models = (headers: Record<string, string>) => fetch(`${g.url}/v1/models`, { headers }).then((r) => r.status)

  test("a stored key and the environment key work", async () => {
    expect(await models({ authorization: `Bearer ${valid}` })).toBe(200)
    expect(await models({ "x-api-key": valid })).toBe(200)
    expect(await models({ authorization: `bearer   ${envKey}` })).toBe(200)
  })

  test("missing, unknown, revoked and expired keys are 401", async () => {
    const r = await fetch(`${g.url}/v1/models`)
    expect(r.status).toBe(401)
    expect(r.headers.get("www-authenticate")).toBe("Bearer")
    expect(await json(r)).toEqual({
      error: {
        message: "Unauthorized: Invalid or missing API key.",
        type: "invalid_request_error",
        param: null,
        code: "invalid_api_key"
      }
    })
    for (const k of [newKey(), revoked, expired]) expect(await models({ authorization: `Bearer ${k}` })).toBe(401)
  })

  test("a browser request never authenticates with a key", async () => {
    expect(
      await models({
        authorization: `Bearer ${valid}`,
        origin: "http://example.com"
      })
    ).toBe(401)
    expect(
      await models({
        authorization: `Bearer ${valid}`,
        "sec-fetch-site": "cross-site"
      })
    ).toBe(401)
  })

  test("a key without the permission is 403", async () => {
    const r = await chat(g, modelsOnly, ask("hi"))
    expect(r.status).toBe(403)
    expect((await json(r)).error.code).toBe("insufficient_permissions")
  })

  test("every response carries a request id", async () => {
    const r = await fetch(`${g.url}/health`)
    expect(r.headers.get("x-localbase-request-id")).toMatch(/^lbreq_[0-9a-f-]{36}$/)
  })
})

describe("no-auth", () => {
  test("serves loopback requests and refuses others", async () => {
    const root = makeRoot()
    const g = await start(root.root, ["--no-auth"])
    try {
      expect((await fetch(`${g.url}/v1/models`)).status).toBe(200)
      const r = await fetch(`${g.url}/v1/models`, {
        headers: { "x-forwarded-for": "10.0.0.1" }
      })
      expect(r.status).toBe(403)
      expect((await json(r)).error.code).toBe("no_auth_request_refused")
    } finally {
      await g.stop()
      root.cleanup()
    }
  })
})

describe("chat", () => {
  const key = newKey()
  let root: ReturnType<typeof makeRoot>
  let g: Gateway
  const cancelLog = () => join(root.root, "cancel.log")

  beforeAll(async () => {
    root = makeRoot({
      keys: [{ raw: key }],
      parallel: "1",
      selected: [MODEL, OTHER_MODEL]
    })
    g = await start(root.root, ["--inference-queue-capacity", "1"], {
      FAKE_CANCEL_LOG: join(root.root, "cancel.log")
    })
  })
  afterAll(async () => {
    await g.stop()
    root.cleanup()
  })

  test("non-streamed: the public model id, injected max_tokens and Server-Timing", async () => {
    const r = await chat(g, key, ask("hi"))
    expect(r.status).toBe(200)
    expect(r.headers.get("server-timing")).toMatch(/^queue;dur=\d+\.\d\d/)
    const body = await json(r)
    expect(body.model).toBe(MODEL)
    // ctx 16384 / 1 slot; default 4096 wins.
    expect(body.choices[0].message.content).toContain("(max_tokens=4096)")
  })

  test("streamed: events, reasoning rename and [DONE]", async () => {
    const r = await chat(g, key, ask("fake:reasoning", { stream: true }))
    expect(r.headers.get("content-type")).toStartWith("text/event-stream")
    const text = await r.text()
    expect(text).toContain('"reasoning":"hm"')
    expect(text).not.toContain("reasoning_content")
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true)
  })

  test("a context overflow is a 400 context_length_exceeded", async () => {
    const r = await chat(g, key, ask("fake:context"))
    expect(r.status).toBe(400)
    expect((await json(r)).error).toMatchObject({
      code: "context_length_exceeded",
      param: "messages"
    })
  })

  test("a full queue is 429 with Retry-After", async () => {
    const slow = chat(g, key, ask("fake:slow 20", { stream: true })).then((r) => r.text())
    await Bun.sleep(150)
    const queued = chat(g, key, ask("hi"))
    await Bun.sleep(100)
    const refused = await chat(g, key, ask("hi"))
    expect(refused.status).toBe(429)
    expect(refused.headers.get("retry-after")).toBe("1")
    expect((await json(refused)).error.code).toBe("inference_queue_full")
    expect(await slow).toContain("[DONE]")
    expect((await queued).status).toBe(200)
  })

  test("a client that goes away cancels the upstream and frees its slot", async () => {
    const abort = new AbortController()
    const r = await chat(g, key, ask("fake:stall", { stream: true }), {}, abort.signal)
    const reader = r.body!.getReader()
    await reader.read()
    abort.abort()
    for (let i = 0; i < 40 && !existsSync(cancelLog()); i++) await Bun.sleep(50)
    expect(readFileSync(cancelLog(), "utf8")).toContain("cancelled")
    // parallel 1: this only runs if the stalled request gave its slot back.
    expect((await chat(g, key, ask("hi"))).status).toBe(200)
  })

  test("a client that leaves while queued gives up its place", async () => {
    // parallel 1, queue capacity 1: one running, one waiting is the most there can be.
    const slow = chat(g, key, ask("fake:slow 20", { stream: true })).then((r) => r.text())
    await Bun.sleep(150)
    const abort = new AbortController()
    const queued = chat(g, key, ask("hi"), {}, abort.signal).catch(() => "aborted")
    await Bun.sleep(100)
    abort.abort()
    expect(await queued).toBe("aborted")
    await Bun.sleep(100)
    // Had the aborted request kept its place, the queue would be full: 429.
    const next = chat(g, key, ask("hi"))
    expect((await next).status).toBe(200)
    expect(await slow).toContain("[DONE]")
  })

  test("a backend crash is a 503, and the next request starts it again", async () => {
    const before = backendPids()
    const r = await chat(g, key, ask("fake:die"))
    expect(r.status).toBe(503)
    expect(r.headers.get("retry-after")).toBe("5")
    const again = await chat(g, key, ask("fake:reply back"))
    expect(again.status).toBe(200)
    expect((await json(again)).choices[0].message.content).toBe("back")
    expect(backendPids()).not.toEqual(before)
  })

  test("another model replaces the backend", async () => {
    const r = await chat(g, key, { ...ask("hi"), model: OTHER_MODEL })
    expect(r.status).toBe(200)
    const body = await json(r)
    expect(body.model).toBe(OTHER_MODEL)
    expect(body.choices[0].message.content).toContain("Qwen3.8-27B-Q4_K_M.gguf")
    expect(g.output()).toContain(`"reason":"switch"`)
  })

  test("a model that is not installed is 409", async () => {
    const other = makeRoot({
      keys: [{ raw: key }],
      selected: [MODEL, "qwen3.6-35b-a3b-iq4_nl_xl"]
    })
    const g2 = await start(other.root)
    try {
      const r = await chat(g2, key, {
        ...ask("hi"),
        model: "qwen3.6-35b-a3b-iq4_nl_xl"
      })
      expect(r.status).toBe(409)
      expect((await json(r)).error.code).toBe("model_install_consent_required")
    } finally {
      await g2.stop()
      other.cleanup()
    }
  })
})

describe("shutdown", () => {
  test("SIGTERM stops the backend and exits", async () => {
    const key = newKey()
    const root = makeRoot({ keys: [{ raw: key }] })
    const g = await start(root.root)
    try {
      expect((await chat(g, key, ask("hi"))).status).toBe(200)
      const pid = /"pid":(\d+)/.exec(g.output())?.[1]
      expect(pid).toBeDefined()
      const code = await g.stop()
      // A stop that went as asked exits 0, as Go's serve does.
      expect(code).toBe(0)
      expect(Bun.spawnSync(["kill", "-0", pid!]).exitCode).not.toBe(0)
      expect(g.output()).toContain(`"reason":"shutdown"`)
      // The run's usage was counted until the stop, then written by its last flush.
      const db = new Database(join(root.root, "local-base.db"))
      try {
        const row = db.query("SELECT COALESCE(SUM(requests), 0) AS n FROM usage_hourly").get() as { n: number }
        expect(row.n).toBeGreaterThan(0)
      } finally {
        db.close()
      }
      const events = readFileSync(join(root.root, "logs", "events.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>)
      const find = (name: string) => events.find((e) => e["eventName"] === name)
      expect(find("gateway.stopping")?.["message"]).toBe("Shutting down on terminated.")
      expect(find("gateway.started")?.["attributes"]).toHaveProperty("commit")
      expect(find("gateway.started")?.["attributes"]).not.toHaveProperty("enabled")
      // The first-run sign-in link was issued, and audited.
      expect(find("audit.local-login-issued")).toBeDefined()
    } finally {
      root.cleanup()
    }
  })
})

describe("memory admission (internal/runtime)", () => {
  const GIB = 2 ** 30
  const host = (dir: string, availableGiB: number, capacityGiB = 64) => {
    const path = join(dir, "small-host.json")
    writeFileSync(
      path,
      JSON.stringify({
        capacityBytes: capacityGiB * GIB,
        unified: true,
        gpuWorkingSetBytes: capacityGiB * GIB,
        availableBytes: availableGiB * GIB,
        pressure: "normal"
      })
    )
    return path
  }

  test("a model the host has no room for now is 503 insufficient_memory, logged", async () => {
    const key = newKey()
    const root = makeRoot({ keys: [{ raw: key }] })
    const g = await start(root.root, [], { LOCALBASE_LAB_HOST_FILE: host(root.root, 1) })
    try {
      const r = await chat(g, key, ask("hi"))
      expect(r.status).toBe(503)
      expect(r.headers.get("retry-after")).toBe("5")
      expect((await json(r)).error.code).toBe("insufficient_memory")
      expect(g.output()).toContain("runtime.memory-admission-rejected")
      expect(g.output()).not.toContain("runtime.starting")
    } finally {
      await g.stop()
      root.cleanup()
    }
  })

  test("a model that can never fit is 422 model_too_large", async () => {
    const key = newKey()
    const root = makeRoot({ keys: [{ raw: key }] })
    const g = await start(root.root, [], { LOCALBASE_LAB_HOST_FILE: host(root.root, 1, 2) })
    try {
      const r = await chat(g, key, ask("hi"))
      expect(r.status).toBe(422)
      expect(r.headers.get("retry-after")).toBeNull()
      expect((await json(r)).error.code).toBe("model_too_large")
    } finally {
      await g.stop()
      root.cleanup()
    }
  })

  test("a running backend is recorded under the root, and the record goes with it", async () => {
    const key = newKey()
    const root = makeRoot({ keys: [{ raw: key }] })
    const g = await start(root.root)
    try {
      expect((await chat(g, key, ask("hi"))).status).toBe(200)
      const dir = join(root.root, "runtime", "backends")
      const records = readdirSync(dir)
      expect(records.length).toBe(1)
      expect(records[0]).toMatch(/^llm-\d+\.json$/)
      await g.stop()
      expect(readdirSync(dir).length).toBe(0)
    } finally {
      await g.stop()
      root.cleanup()
    }
  })

  test("a second gateway on the root is refused and leaves the first one's backend running", async () => {
    const key = newKey()
    const root = makeRoot({ keys: [{ raw: key }] })
    const g = await start(root.root)
    try {
      expect((await chat(g, key, ask("hi"))).status).toBe(200)
      const dir = join(root.root, "runtime", "backends")
      expect(readdirSync(dir).length).toBe(1)
      // Same root, other ports: it must not take the lock, so it must not sweep the live backend.
      const second = await start(root.root)
      expect(await second.proc.exited).not.toBe(0)
      expect(second.output()).toContain(`another LocalBase gateway (pid ${g.proc.pid}) is serving`)
      expect(readdirSync(dir).length).toBe(1)
      expect((await chat(g, key, ask("still here"))).status).toBe(200)
      await g.stop()
      expect(existsSync(join(root.root, "runtime", "gateway.lock"))).toBe(false)
    } finally {
      await g.stop()
      root.cleanup()
    }
  }, 30_000)
})

describe("switch failure (llm_switch.go)", () => {
  test("a switch the host has no room for keeps the current model (switch-preflight)", async () => {
    const key = newKey()
    const root = makeRoot({ keys: [{ raw: key }], selected: [MODEL, OTHER_MODEL] })
    const hostFile = join(root.root, "host.json")
    writeFileSync(
      hostFile,
      JSON.stringify({
        capacityBytes: 64 * 2 ** 30,
        unified: true,
        gpuWorkingSetBytes: 64 * 2 ** 30,
        // Leave enough for the first model. Even crediting its full projection when a
        // process footprint is unavailable, the second model must fail before eviction.
        availableBytes: 12 * 2 ** 30,
        pressure: "normal"
      })
    )
    const g = await start(root.root, [], { LOCALBASE_LAB_HOST_FILE: hostFile })
    try {
      expect((await chat(g, key, ask("hi"))).status).toBe(200)
      const refused = await chat(g, key, { ...ask("hi"), model: OTHER_MODEL })
      expect(refused.status).toBe(503)
      expect((await json(refused)).error.code).toBe("insufficient_memory")
      expect(g.output()).toContain(`"stage":"switch-preflight"`)
      expect(g.output()).not.toContain(`"reason":"switch"`)
      expect((await chat(g, key, ask("hi"))).status).toBe(200)
    } finally {
      await g.stop()
      root.cleanup()
    }
  }, 30_000)

  test("a model that fails to start restores the previous one", async () => {
    const key = newKey()
    const root = makeRoot({ keys: [{ raw: key }], selected: [MODEL, OTHER_MODEL] })
    const g = await start(root.root, [], { FAKE_FAIL_MODEL: "Qwen3.8-27B" })
    const starts = () =>
      g
        .output()
        .split("\n")
        .filter((l) => l.includes(`"eventName":"runtime.starting"`)).length
    try {
      expect((await chat(g, key, ask("hi"))).status).toBe(200)
      const failed = await chat(g, key, { ...ask("hi"), model: OTHER_MODEL })
      expect(failed.status).toBe(503)
      expect(g.output()).toContain("runtime.switch-rollback")
      expect(starts()).toBe(3) // the first model, the failed one, the restored first model
      expect((await chat(g, key, ask("hi"))).status).toBe(200)
      expect(starts()).toBe(3) // served by the restored backend
    } finally {
      await g.stop()
      root.cleanup()
    }
  }, 30_000)
})
