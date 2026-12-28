// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A gateway over fake backends that exports to a collector, and one request of each kind an operator
 * looks for in its traces. Everything private a request can carry holds a distinctive value.
 */
import { randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CHAT, type Gateway, startGateway } from "../browser/gateway.ts"
import { portBlock, watchedProcesses } from "../browser/processes.ts"
import { wav } from "../browser/wav.ts"
import { removeDir, tempDir } from "../fixture.ts"

export { CHAT }
export const OTHER_CHAT = "qwen3.8-27b-q4_k_m"
export const EMBEDDING = "qwen3-embedding-0.6b-q8_0"
export const IMAGE = "dreamshaper-8-lcm"
const QUEUE_CAPACITY = 16

/** Private values, by where a request carries them. */
export const PRIVATE = {
  prompt: "zebra-prompt-wording",
  answer: "zebra-answer-wording",
  audioName: "zebra-audio-name",
  spokenHint: "zebra-spoken-hint",
  transcript: "harbor was quiet",
  query: "zebra-query-value",
  path: "zebra-path-segment",
  email: "zebra-person",
  homeUser: "zebra-home-user",
  homeFile: "zebra-home-file",
  spacedFile: "zebra spaced name",
  model: "zebra-model-name",
  keyName: "zebra-key-name",
  refusedKey: "zebra-refused-key",
  hubToken: "zebraHubTokenValue",
  collectorToken: "zebra-collector-token"
} as const

const TRACED = [
  "chat",
  "stream",
  "loading",
  "queued",
  "crowd",
  "queueFull",
  "switching",
  "refused",
  "failed",
  "crashed",
  "cancelled",
  "transcription",
  "embedding",
  "image",
  "run",
  "runFailed",
  "page",
  "change",
  "invitation",
  "hubToken",
  "import",
  "importFile",
  "importFailed",
  "unmatched",
  "unauthorized"
] as const
export type Traced = (typeof TRACED)[number]

const takePort = portBlock()

/** A gateway that exports to `collectorUrl`, on a root of its own. */
export const startTraced = async (collectorUrl: string, env: Record<string, string> = {}) => {
  const dir = tempDir("lb-traced-")
  const bin = join(dir, "bin")
  mkdirSync(bin)
  const processes = watchedProcesses(bin)
  const gateway = await startGateway({
    processes,
    takePort,
    dir: join(dir, "gateway"),
    bin,
    withoutVideo: true,
    prepareRoot: async (_, cli) => void (await cli("configure", "--allow-local-path-imports")),
    env: {
      OTEL_EXPORTER_OTLP_ENDPOINT: collectorUrl,
      OTEL_EXPORTER_OTLP_HEADERS: `x-token=${PRIVATE.collectorToken}`,
      GGML_FAKE_STARTUP_MS: "300",
      ...env
    }
  })
  return {
    gateway,
    cleanup: async () => {
      await gateway.stop()
      await processes.stop()
      removeDir(dir)
    }
  }
}

/** What is asked again and again, or once for every page, and is no request an operator looks for. */
export const UNTRACED = ["/health", "/health/ready", "/app/strip", "/app/models/import/jobs/job"]

const ACCESS = "/_localbase/access-management"

const eventually = async (what: string, ok: () => Promise<boolean>) => {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; await Bun.sleep(20)) if (await ok()) return
  throw new Error(`timed out waiting for ${what}`)
}

/** Signs in with a one-time link and returns the session cookie. */
const signIn = async (gateway: Gateway) => {
  const { data } = JSON.parse(await gateway.cli("--json", "access", "login-link")) as { data: { url: string } }
  const link = new URL(data.url)
  const token = link.hash.replace(/^#(?:token=)?/, "") || (link.searchParams.get("token") ?? "")
  const answer = await fetch(`${gateway.base}/app/login/once`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: gateway.base },
    body: new URLSearchParams({ token })
  })
  const cookie = answer.headers.get("set-cookie")?.split(";")[0] ?? ""
  if (cookie === "") throw new Error(`the sign-in link was refused: ${answer.status}`)
  return { cookie, linkToken: token }
}

/** Sends one request of each kind and waits until the gateway has finished them. */
export const sendEveryKind = async (gateway: Gateway) => {
  const key = gateway.keys[0]!
  const traces = Object.fromEntries(TRACED.map((name) => [name, randomBytes(16).toString("hex")])) as Record<
    Traced,
    string
  >
  const traceparent = (name: Traced) => `00-${traces[name]}-00f067aa0ba902b7-01`
  const send = (name: Traced, path: string, init: RequestInit & { readonly json?: unknown } = {}) => {
    const { json, headers, ...rest } = init
    return fetch(gateway.base + path, {
      redirect: "manual",
      ...rest,
      headers: {
        authorization: `Bearer ${key}`,
        traceparent: traceparent(name),
        ...(json === undefined ? {} : { "content-type": "application/json" }),
        ...(headers as Record<string, string>)
      },
      ...(json === undefined ? {} : { method: "POST", body: JSON.stringify(json) })
    })
  }
  const chat = (name: Traced, content: string, more: object = {}, init: RequestInit = {}) =>
    send(name, "/v1/chat/completions", {
      ...init,
      json: {
        model: CHAT,
        messages: [
          { role: "system", content: PRIVATE.prompt },
          { role: "user", content }
        ],
        ...more
      }
    })
  const reply = `fake:reply ${PRIVATE.answer}`
  const settled = async (answer: Promise<Response>, status: number) => {
    const got = await answer
    const body = await got.text()
    if (got.status !== status) throw new Error(`${got.url} answered ${got.status}, not ${status}: ${body}`)
    return body
  }

  await settled(chat("loading", reply), 200)
  await settled(chat("chat", reply), 200)
  await settled(chat("stream", reply, { stream: true, stream_options: { include_usage: true } }), 200)

  const holding = new AbortController()
  const held = await chat("cancelled", "fake:stall", { stream: true }, { signal: holding.signal })
  await held.body!.getReader().read()
  const queued = settled(chat("queued", reply), 200)
  const leaving = new AbortController()
  const crowd = Array.from({ length: QUEUE_CAPACITY - 1 }, () =>
    chat("crowd", reply, {}, { signal: leaving.signal }).catch(() => undefined)
  )
  await Bun.sleep(200)
  await settled(chat("queueFull", reply), 429)
  leaving.abort()
  await Promise.all(crowd)
  holding.abort()
  await queued

  await settled(chat("switching", reply, { model: OTHER_CHAT }), 200)
  await settled(chat("refused", reply, { model: PRIVATE.model }), 404)
  await settled(chat("failed", `fake:die ${PRIVATE.prompt}`), 503)
  const crashing = (await chat("crashed", "fake:slow 200", { stream: true })).body!.getReader()
  await crashing.read()
  await gateway.killBackends("llama-server")
  while (!(await crashing.read()).done);
  await settled(send("embedding", "/v1/embeddings", { json: { model: EMBEDDING, input: PRIVATE.prompt } }), 200)
  const picture = { model: IMAGE, prompt: PRIVATE.prompt, size: "512x512" }
  await settled(send("image", "/v1/images/generations", { json: picture }), 200)

  const audio = new FormData()
  audio.append("file", new Blob([new Uint8Array(wav(1))]), `${PRIVATE.audioName}.wav`)
  audio.append("model", "whisper-base-q8_0")
  audio.append("prompt", PRIVATE.spokenHint)
  await settled(send("transcription", "/v1/audio/transcriptions", { method: "POST", body: audio }), 200)

  const field = async (path: string, name: string) => {
    const answer = await fetch(gateway.base + path, { headers: { authorization: `Bearer ${key}` } })
    return ((await answer.json()) as Record<string, unknown>)[name]
  }
  for (const [name, content, status] of [
    ["run", reply, "completed"],
    ["runFailed", "fake:die", "failed"]
  ] as const) {
    const json = { model: CHAT, stream: true, messages: [{ role: "user", content }] }
    const run = JSON.parse(await settled(send(name, "/_localbase/runs/v1/chat/completions", { json }), 202)) as {
      readonly id: string
    }
    await eventually(name, async () => (await field(`/_localbase/runs/${run.id}`, "status")) === status)
  }

  const { cookie, linkToken } = await signIn(gateway)
  await settled(send("page", `/app/settings?note=${PRIVATE.query}`, { headers: { authorization: "", cookie } }), 200)
  const made = await settled(
    send("change", "/_localbase/api-keys", {
      json: { action: "create", name: PRIVATE.keyName, scopes: ["models:read"] }
    }),
    201
  )
  const madeKey = /lb_[A-Za-z0-9_-]+/.exec(made)?.[0] ?? ""
  const provider = { kind: "cloudflare-access", teamDomain: "team.cloudflareaccess.com", audience: "aud" }
  const access = { action: "configure-cloudflare", provider, origin: "https://lb.example.test" }
  await settled(send("invitation", ACCESS, { json: { ...access, permissions: ["models:read"] } }), 200)
  const role = { name: "manager", description: "", permissions: ["access:read", "access:manage"] }
  const bindings = [{ kind: "email", role: role.name, email: `${PRIVATE.email}@example.org` }]
  const policy = { roles: [role], bindings, defaultRole: null }
  await settled(
    send("invitation", ACCESS, { json: { action: "apply-policy", expectedPolicyRevision: null, policy } }),
    200
  )
  const email = `${PRIVATE.email}@example.com`
  await settled(send("invitation", ACCESS, { json: { action: "invite-user", email, roles: [role.name] } }), 201)
  await settled(
    send("hubToken", "/_localbase/hf-token", { json: { action: "save", token: `hf_${PRIVATE.hubToken}` } }),
    200
  )
  const importing = (name: Traced, action: string, source: string, status: number, more: object = {}) =>
    settled(
      send(name, "/_localbase/model-imports", {
        json: { action, source, task: "chat", id: "imported-model", ...more }
      }),
      status
    )
  await importing("import", "resolve", `/Users/${PRIVATE.homeUser}/models/${PRIVATE.homeFile}.gguf`, 400)
  const models = join(gateway.root, "..", PRIVATE.homeUser)
  mkdirSync(models)
  writeFileSync(join(models, `${PRIVATE.homeFile}.gguf`), "not a model")
  await importing("importFile", "start", join(models, `${PRIVATE.homeFile}.gguf`), 202)
  writeFileSync(join(models, `${PRIVATE.spacedFile}.gguf`), "not the model")
  const wrong = { id: "wrong-model", sha256: "0".repeat(64) }
  const spaced = join(models, `${PRIVATE.spacedFile}.gguf`)
  const { job } = JSON.parse(await importing("importFailed", "start", spaced, 202, wrong)) as { readonly job: string }
  await eventually("the import", async () => (await field(`/_localbase/model-imports?id=${job}`, "state")) === "failed")
  const named = { authorization: `Bearer ${madeKey}` }
  await settled(send("unmatched", `/v1/${PRIVATE.path}?api_key=${PRIVATE.query}`, { headers: named }), 404)
  await settled(send("unauthorized", "/v1/models", { headers: { authorization: `Bearer ${PRIVATE.refusedKey}` } }), 401)

  for (const path of UNTRACED) await fetch(gateway.base + path, { headers: { cookie } }).then((r) => r.text())
  const local = readFileSync(join(gateway.root, "logs/events.jsonl"), "utf8")
  const signIns = [...local.matchAll(/"(?:session|link)_id":"([^"]+)"/g)].map((m) => m[1]!)
  if (signIns.length === 0) throw new Error("the sign-in was not logged")
  return {
    traces,
    secrets: [
      ...Object.values(PRIVATE),
      ...signIns,
      key,
      madeKey,
      cookie.slice(cookie.indexOf("=") + 1),
      linkToken,
      gateway.root
    ]
  }
}
