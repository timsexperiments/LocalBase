// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * backend_audit_test.go, profile_log_test.go and connect_snippets_test.go: choosing what runs a model
 * is on record, an import says in the gateway's log what the huggingface profile can't name, and
 * what Connect hands out works against a real gateway.
 */
import { afterEach, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { clients, find, type Target } from "../../../src/connect/Connect.ts"
import { PRIVATE_IMPORTS_KEY } from "../../../src/store/localSchema.ts"
import { CHAT_MODEL, chatBody, type Gateway, newGateway, waitFor } from "../gatewaytest.ts"

const HF = process.env["HF_ENDPOINT"]
afterEach(() => {
  if (HF === undefined) delete process.env["HF_ENDPOINT"]
  else process.env["HF_ENDPOINT"] = HF
})

/** importAPIGateway: the library, no model configured, and a models:manage key. */
const importAPIGateway = async () => {
  const g = await newGateway({ fake: true, withLibrary: true })
  return { g, key: await g.key("models:manage") }
}

const post = async (g: Gateway, path: string, credential: string, body: unknown) => {
  const res = await g.fetch(path, {
    method: "POST",
    token: credential,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  })
  return { status: res.status, body: await res.text() }
}

type Event = { readonly message: string; readonly level: string; readonly ann: Readonly<Record<string, unknown>> }

// Choosing what runs a model is on record: who, which model, which backend. What a refused caller
// sends stays out of the log.
test("choosing a backend is audited", async () => {
  const { g, key } = await importAPIGateway()
  const readOnly = await g.key("models:read")
  const route = "/_localbase/model-backend"
  let r = await post(g, route, key, { action: "set", model: CHAT_MODEL, backendId: "llama.cpp-cpu" })
  expect([r.status, r.body]).toEqual([200, r.body])
  r = await post(g, route, key, { action: "reset", model: CHAT_MODEL })
  expect([r.status, r.body]).toEqual([200, r.body])
  const planted = "planted-value-q7"
  expect((await post(g, route, key, { action: "set", model: CHAT_MODEL, backendId: planted })).status).toBe(400)
  expect((await post(g, route, key, { action: "set", model: planted, backendId: "llama.cpp-cpu" })).status).toBe(404)
  expect(
    (await post(g, route, readOnly, { action: "set", model: CHAT_MODEL, backendId: "llama.cpp-cpu" })).status
  ).toBe(403)
  const events = (name: string): Array<Event> => g.logs.events(name)
  const changed = events("audit.model-backend-changed")
  expect(changed.length).toBe(2)
  const want = [
    { action: "set", backend_id: "llama.cpp-cpu" },
    { action: "reset", backend_id: "" }
  ]
  changed.forEach((e, i) => {
    expect([
      e.ann["action"],
      e.ann["backend_id"],
      e.ann["actor_kind"],
      String(e.ann["actor_id"]).startsWith("key_"),
      e.ann["target_kind"],
      e.ann["target_id"]
    ]).toEqual([want[i]?.action, want[i]?.backend_id, "api-key", true, "model", CHAT_MODEL])
  })
  const refused = events("audit.model-backend-refused")
  expect(refused.length).toBe(3)
  expect(refused[2]?.ann["status"]).toBe(403)
  expect(String(refused[2]?.ann["reason"] ?? "")).not.toBe("")
  const all = JSON.stringify(g.logs.records)
  expect(all).not.toContain(planted)
  expect(all).not.toContain(key)

  // Choosing one while importing counts too. Automatic isn't a choice.
  await Effect.runPromise(g.store.setSetting(PRIVATE_IMPORTS_KEY, "on"))
  const source = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      const first = new Uint8Array(16 << 10)
      if (req.headers.get("range") === "bytes=0-0") return new Response(first)
      // Then hold the download open, as a slow source does, until the import is cancelled.
      const body = new ReadableStream<Uint8Array>({
        start: (c) => c.enqueue(first),
        pull: () => new Promise((resolve) => setTimeout(resolve, 30_000)),
        cancel: () => {}
      })
      return new Response(body)
    }
  })
  try {
    const start = async (id: string, backend: string) => {
      const body: Record<string, unknown> = {
        action: "start",
        source: `http://127.0.0.1:${source.port}/m.gguf`,
        allowHttp: true,
        confirmCustomSource: true,
        task: "chat",
        id
      }
      if (backend !== "") body["backend"] = backend
      const res = await post(g, "/_localbase/model-imports", key, body)
      expect([res.status, res.body]).toEqual([202, res.body])
      return String((JSON.parse(res.body) as { job?: unknown }).job)
    }
    const jobs = [await start("chose", "llama.cpp-cpu"), await start("auto", "auto"), await start("none", "")]
    for (const job of jobs) {
      const res = await post(g, "/_localbase/model-imports", key, { action: "cancel", job })
      expect([res.status, res.body]).toEqual([200, res.body])
    }
    // A cancel answers at once, and the job ends on its own: wait for that, so nothing writes under
    // the root while it is removed.
    for (const job of jobs) {
      let state = ""
      const ended = await waitFor(10_000, async () => {
        const res = await g.fetch("/_localbase/model-imports?id=" + job, { token: key })
        state = String((JSON.parse(await res.text()) as { state?: unknown }).state)
        return state !== "running"
      })
      expect([job, ended, state]).toEqual([job, true, "cancelled"])
    }
    const staging = join(g.root.dir, "models", ".staging")
    expect(fs.existsSync(staging) ? fs.readdirSync(staging) : []).toEqual([])
    const after = events("audit.model-backend-changed")
    expect(after.length).toBe(3)
    const e = after[2]!
    expect([
      e.ann["action"],
      e.ann["target_id"],
      e.ann["backend_id"],
      String(e.ann["actor_id"]).startsWith("key_")
    ]).toEqual(["import", "chose", "llama.cpp-cpu", true])
  } finally {
    source.stop(true)
  }
}, 30_000)

// What the huggingface profile names and can't is said in the gateway's own log, as an event, when an
// import is resolved. The source is a path on this computer, refused without contacting anything.
test("an import logs what the huggingface profile can't name", async () => {
  delete process.env["HF_ENDPOINT"]
  const { g, key } = await importAPIGateway()
  const profiles = join(g.root.dir, "credentials", "auth-profiles.json")
  fs.mkdirSync(join(g.root.dir, "credentials"), { recursive: true, mode: 0o700 })
  fs.writeFileSync(profiles, `{"profiles":[{"id":"huggingface","origins":["https://evil.example"]}]}`, { mode: 0o600 })
  const r = await post(g, "/_localbase/model-imports", key, {
    action: "resolve",
    source: "./model.gguf",
    task: "chat",
    id: "x"
  })
  const want = `The huggingface download profile names "https://evil.example", which isn't Hugging Face's own, so the Hugging Face token isn't sent there.`
  const found = g.logs.events("acquire.profile-origin-ignored").some((e) => e.message === want && e.level === "Warn")
  expect([found, r.status]).toEqual([true, r.status])
})

/**
 * Runs a shell script with only a PATH, as Go's test does, and returns its output. Not spawnSync: the
 * gateway it talks to answers on this thread.
 */
const sh = async (script: string) => {
  const p = Bun.spawn(["sh", "-c", script], {
    env: { PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin" },
    stdout: "pipe",
    stderr: "pipe"
  })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { ok: code === 0, stdout: out, out: out + err }
}

// What Connect hands out works (DESIGN §30.7): the curl snippet, run by a real shell with a real
// curl, gets a real answer from a real gateway, using the scopes the page's one tap grants.
test.skipIf(Bun.which("curl") === null)(
  "Connect's snippets work against the gateway",
  async () => {
    const g = await newGateway({ fake: true })
    const key = await g.key("inference:chat", "models:read")
    // A snippet runs once; wait for the backend first, so its request isn't the one that starts it.
    const ready = await waitFor(60_000, async () => {
      const res = await g.fetch("/v1/chat/completions", {
        method: "POST",
        token: key,
        headers: { "Content-Type": "application/json" },
        body: chatBody("hi")
      })
      const text = await res.text()
      if (res.status !== 200 && res.status !== 503) throw new Error(`waiting for the backend: ${res.status} ${text}`)
      return res.status === 200
    })
    expect(ready).toBe(true)
    const target: Target = { baseURL: g.url + "/v1", model: CHAT_MODEL, key }
    const curl = find("curl", target)
    expect(curl).toBeDefined()
    const run = await sh(curl!.snippets.map((s) => s.text).join("\n"))
    expect([run.ok, run.out]).toEqual([true, run.out])
    const reply = JSON.parse(run.stdout.slice(run.stdout.indexOf("{"))) as { object?: string; choices?: Array<unknown> }
    expect([reply.object, (reply.choices ?? []).length > 0]).toEqual(["chat.completion", true])

    // An unfilled snippet tells the person, rather than authenticating by accident.
    const unfilled = find("curl", { baseURL: g.url + "/v1", model: CHAT_MODEL })!
    const plain = await sh(unfilled.snippets.map((s) => s.text).join("\n"))
    expect([plain.ok, plain.out.includes("invalid_api_key")]).toEqual([true, true])

    // Every client's base URL is the one that serves the API, with the key it was given.
    for (const c of clients(target)) {
      expect([
        c.id,
        c.snippets
          .map((s) => s.text)
          .join("")
          .includes(target.baseURL)
      ]).toEqual([c.id, true])
    }
    const models = await fetch(target.baseURL + "/models", { headers: { Authorization: "Bearer " + key } })
    await models.text()
    expect(models.status).toBe(200)
  },
  90_000
)
