// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The Hugging Face token: checked with the Hub before it is kept, and never shown again. */
import { afterAll, expect, onTestFinished, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { keyFileOf } from "../../../src/secrets/vault.ts"
import { cloneConfig } from "../../../src/store/config.ts"
import { cases, newGateway } from "../gatewaytest.ts"
import { ask, HOST, keyPrincipal, outcome, post } from "./admin.ts"

const HF = "/_localbase/hf-token"
const TOKEN = "hf_abcdefgh"
const save = { action: "save", token: TOKEN }

let answer: (r: Request) => Response = () => new Response("", { status: 500 })
const hub = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => answer(r) })
afterAll(() => hub.stop(true))
const hubGateway = () => newGateway({ env: { HF_ENDPOINT: hub.url.origin + "//" } })

test("a token the Hub knows is kept, reaches the running configuration, and can be cleared", async () => {
  const g = await hubGateway()
  const asked: Array<string | null> = []
  answer = (r) => {
    asked.push(new URL(r.url).pathname, r.headers.get("authorization"))
    return Response.json({ name: "someone", auth: { accessToken: { role: "read" } }, extra: 1 })
  }
  const overridden = cloneConfig(g.llm.config())
  overridden.llmHost = "override.example"
  g.llm.setConfig(overridden)
  const running = () => [g.llm.config().hfToken, g.llm.config().llmHost]
  const check = { name: "someone", role: "read", state: "valid" }
  const saved = await post(g, HF, [HOST, { ...save, token: `  ${TOKEN}  ` }, "200"])
  expect(saved.json).toEqual({ check, configured: true, envAvailable: false, source: "saved" })
  expect(saved.headers.get("cache-control")).toBe("no-store")
  expect(asked).toEqual(["/api/whoami-v2", `Bearer ${TOKEN}`])
  expect(running()).toEqual([TOKEN, "override.example"])
  expect((await Effect.runPromise(g.store.loadConfig())).hfToken).toBe(TOKEN)
  expect((await post(g, HF, [HOST, { action: "validate" }, "200"])).json.check).toEqual(check)
  expect((await ask(g, HOST, "GET", HF)).body).not.toContain(TOKEN)
  const cleared = await post(g, HF, [HOST, { action: "clear" }, "200"])
  expect(cleared.json).toEqual({ configured: false, envAvailable: false, source: null })
  expect(running()).toEqual(["", "override.example"])
  await post(g, HF, [HOST, { action: "validate" }, "409 hf_token_missing"], [HOST, { ...save, validate: false }, "200"])
  expect(asked.length).toBe(4)
})

test("a token the Hub rejects is not saved", async () => {
  const g = await hubGateway()
  answer = () => new Response("", { status: 401 })
  await post(g, HF, [HOST, save, "400 hf_token_invalid"])
  expect((await Effect.runPromise(g.store.loadConfig())).hfToken).toBe("")
})

cases<[string, () => Response, string]>(
  [
    [
      "a Hub that fails doesn't stop a save",
      () => new Response("", { status: 500 }),
      "Hugging Face answered 500 while checking the token."
    ],
    [
      "nor does one that answers something else",
      () => Response.json({ name: 5 }),
      "Hugging Face sent an unexpected answer while checking the token."
    ]
  ],
  async (_, says, message) => {
    const g = await hubGateway()
    answer = says
    expect((await post(g, HF, [HOST, save, "200"])).json.check).toEqual({ message, state: "unreachable" })
  }
)

test("who and what the route refuses", async () => {
  const g = await hubGateway()
  await post(
    g,
    HF,
    [undefined, save, "401 invalid_api_key"],
    [keyPrincipal("k", "models:read"), save, "403 insufficient_permissions"],
    [HOST, `{`, "400 validation_failed"],
    [HOST, { action: "clear", pad: "x".repeat(1100) }, "413 validation_failed"]
  )
  expect(outcome(await ask(g, keyPrincipal("k", "models:read"), "GET", HF))).toBe("403 insufficient_permissions")
  for (const body of [
    { ...save, token: "short" },
    { ...save, token: "has space inside" },
    { ...save, validate: null },
    { action: "save" },
    { action: "clear", token: TOKEN },
    { action: "validate", validate: true },
    { action: "other" },
    { action: "clear", x: 1 }
  ])
    await post(g, HF, [HOST, body, "400 validation_failed"])
})

test("a token that can't be encrypted isn't saved, and the answer says what to do", async () => {
  const g = await newGateway()
  await post(g, HF, [HOST, { ...save, validate: false }, "200"])
  const stored = async () => (await Effect.runPromise(g.store.sql`SELECT hf_token AS token FROM config`))[0]?.["token"]
  const before = await stored()
  expect(before).toStartWith("localbase-sealed:")
  // Another key in place of the one that encrypted it. The tests of one run share this file, so it goes back.
  const file = await Effect.runPromise(keyFileOf(g.root.dir))
  const key = fs.readFileSync(file)
  onTestFinished(() => fs.writeFileSync(file, key))
  fs.writeFileSync(file, Buffer.alloc(32, 7).toString("base64"))
  const next = { ...save, token: "hf_another1", validate: false }
  const r = await post(g, HF, [HOST, next, "409 secrets_key_unavailable"])
  expect(r.json.error.message).toContain("Put the right key there.")
  expect(await stored()).toBe(before)
  fs.writeFileSync(file, key)
  await post(g, HF, [HOST, next, "200"])
  expect((await Effect.runPromise(g.store.loadConfig())).hfToken).toBe("hf_another1")
})

test("a record of a key that isn't there refuses nothing while nothing is encrypted, and the token isn't kept as text", async () => {
  const g = await newGateway()
  const record = join(g.root.dir, "encryption.json")
  fs.writeFileSync(record, `{"version":1,"key":"0000000000000000","path":"/gone.key"}`, { mode: 0o600 })
  await post(g, HF, [HOST, { ...save, validate: false }, "200"])
  const [row] = await Effect.runPromise(g.store.sql`SELECT hf_token AS token FROM config`)
  expect(row?.["token"]).toStartWith(`localbase-sealed:v1:${JSON.parse(fs.readFileSync(record, "utf8")).key}:`)
  for (const name of fs.readdirSync(g.root.dir).filter((n) => n.startsWith("local-base.db"))) {
    expect(fs.readFileSync(join(g.root.dir, name)).includes(TOKEN)).toBe(false)
  }
})
