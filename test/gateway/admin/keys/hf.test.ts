// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** /_localbase/hf-token over the keys Handler. */
import { afterAll, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { PERMISSIONS, type Principal } from "../../../../src/auth/auth.ts"
import { cloneConfig, type Config, emptyConfig, loadConfig, saveConfig } from "../../../../src/store/config.ts"
import { cleanUpAfterAll, run } from "../../../store/helpers.ts"
import { type Harness, HF_ROUTE, HOST, newHarness } from "./harness.ts"

cleanUpAfterAll()
const harnesses: Array<Harness> = []
afterAll(async () => {
  for (const h of harnesses.splice(0)) await h.close()
})

/** The Hub: answers whoami-v2 with status and body, and records the token it was asked about. */
const hub = (status: number, body: string) => {
  const asked: Array<string> = []
  const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
    const h = new Headers(init?.headers)
    asked.push(h.get("authorization") ?? "")
    return new Response(body, { status })
  }) as typeof fetch // a fake of fetch's one call shape the route uses
  return { fetcher, asked }
}

const configured = async (fetcher?: typeof fetch) => {
  let llmConfig: Config = emptyConfig()
  const llm = { config: () => llmConfig, setConfig: (c: Config) => void (llmConfig = c) }
  const k = await newHarness({ llm, ...(fetcher === undefined ? {} : { fetch: fetcher }) })
  harnesses.push(k)
  // A configured root: a save checks the row it writes.
  const saved: Config = {
    ...emptyConfig(),
    root: "/srv/localbase",
    llmHost: "127.0.0.1",
    llmPort: 25499,
    ctxSize: 8192,
    ctxMode: "auto",
    parallel: "1",
    gatewayHost: "127.0.0.1",
    gatewayPort: 25498,
    sttHost: "127.0.0.1",
    sttPort: 25497,
    selected: { llm: ["m"] },
    active: { llm: "m" }
  }
  await run(saveConfig(k.st.sql, saved))
  return { k, llm }
}

describe("hf token", () => {
  // Downloads read the token from the running configuration, which saving didn't update.
  test("a saved token reaches the running configuration", async () => {
    const { k, llm } = await configured()
    const over = cloneConfig(llm.config())
    over.llmHost = "override.example"
    llm.setConfig(over)
    let r = await k.post("", HF_ROUTE, `{"action":"save","token":"hf_abcdefgh","validate":false}`)
    expect(r.status, r.body).toBe(200)
    expect([llm.config().hfToken, llm.config().llmHost]).toEqual(["hf_abcdefgh", "override.example"])
    expect((await run(loadConfig(k.st.sql))).hfToken).toBe("hf_abcdefgh")
    expect(JSON.parse(r.body)).toEqual({ configured: true, envAvailable: false, source: "saved" })
    r = await k.post("", HF_ROUTE, `{"action":"clear"}`)
    expect(r.status).toBe(200)
    expect([llm.config().hfToken, llm.config().llmHost]).toEqual(["", "override.example"])
    expect(r.body).toBe(`{"configured":false,"envAvailable":false,"source":null}`)
    expect(r.headers.get("cache-control")).toBe("no-store")
  })

  test("a save asks the Hub first, and keeps what it says", async () => {
    const valid = hub(200, `{"name":"someone","auth":{"accessToken":{"role":"read"}},"extra":1}`)
    const { k } = await configured(valid.fetcher)
    const r = await k.post("", HF_ROUTE, `{"action":"save","token":"  hf_abcdefgh  "}`)
    expect(r.status, r.body).toBe(200)
    expect(valid.asked).toEqual(["Bearer hf_abcdefgh"])
    expect(r.body).toBe(
      `{"check":{"name":"someone","role":"read","state":"valid"},"configured":true,"envAvailable":false,"source":"saved"}`
    )
    // validate checks the saved one.
    const again = await k.post("", HF_ROUTE, `{"action":"validate"}`)
    expect(JSON.parse(again.body).check.state).toBe("valid")
  })

  test("a token the Hub rejects is not saved", async () => {
    const { k } = await configured(hub(401, "").fetcher)
    const r = await k.post("", HF_ROUTE, `{"action":"save","token":"hf_abcdefgh"}`)
    expect([r.status, r.code]).toEqual([400, "hf_token_invalid"])
    expect((await run(loadConfig(k.st.sql))).hfToken).toBe("")
  })

  test("what an unreachable or odd Hub says", async () => {
    for (const [status, body, message] of [
      [500, "", "Hugging Face answered 500 while checking the token."],
      [200, `{"name":5}`, "Hugging Face sent an unexpected answer while checking the token."],
      [200, `not json`, "Hugging Face sent an unexpected answer while checking the token."]
    ] as const) {
      const { k } = await configured(hub(status, body).fetcher)
      const r = await k.post("", HF_ROUTE, `{"action":"save","token":"hf_abcdefgh"}`)
      expect(r.status).toBe(200)
      expect(JSON.parse(r.body).check).toEqual({ message, state: "unreachable" })
    }
    const failing = (async () => {
      throw new Error("offline")
    }) as unknown as typeof fetch // a fetch that cannot connect
    const { k } = await configured(failing)
    const r = await k.post("", HF_ROUTE, `{"action":"save","token":"hf_abcdefgh"}`)
    expect(JSON.parse(r.body).check).toEqual({
      message: "Could not reach Hugging Face to check the token.",
      state: "unreachable"
    })
  })

  test("refusals", async () => {
    const { k } = await configured()
    const bad = "Expected a Hugging Face access token without spaces (8 to 256 characters)."
    for (const body of [
      `{"action":"save","token":"short"}`,
      `{"action":"save","token":"has space inside"}`,
      `{"action":"save","token":"hf_abcdefgh","validate":null}`,
      `{"action":"save"}`,
      `{"action":"clear","token":"hf_abcdefgh"}`,
      `{"action":"validate","validate":true}`,
      `{"action":"other"}`,
      `{"action":"clear","x":1}`
    ]) {
      const r = await k.post("", HF_ROUTE, body)
      expect([r.status, JSON.parse(r.body).error.message], body).toEqual([400, bad])
    }
    let r = await k.post("", HF_ROUTE, `{`)
    expect(JSON.parse(r.body).error.message).toBe("Invalid Hugging Face token payload.")
    r = await k.post("", HF_ROUTE, `{"action":"clear","pad":"${"x".repeat(1100)}"}`)
    expect([r.status, r.headers.get("connection")]).toEqual([413, "close"])
    r = await k.post("", HF_ROUTE, `{"action":"validate"}`)
    expect([r.status, r.code]).toEqual([409, "hf_token_missing"])
    const reader: Principal = { kind: "api-key", id: "k", name: "", permissions: ["models:read"] }
    expect((await k.call(reader, "GET", HF_ROUTE)).status).toBe(403)
    expect((await k.call(HOST, "DELETE", HF_ROUTE)).headers.get("allow")).toBe("GET, POST")
    const anonymous: Principal = { kind: "anonymous", id: "", name: "", permissions: PERMISSIONS }
    expect((await k.call(anonymous, "DELETE", HF_ROUTE)).status).toBe(401)
    const got = await k.call(HOST, "GET", HF_ROUTE)
    expect([got.status, got.body]).toEqual([200, `{"configured":false,"envAvailable":false,"source":null}`])
  })

  test("HF_ENDPOINT moves the check", async () => {
    const seen: Array<string> = []
    const fetcher = (async (url: string | URL | Request) => {
      seen.push(String(url))
      return new Response(`{}`, { status: 200 })
    }) as typeof fetch // records the URL only
    const { checkHFToken } = await import("../../../../src/gateway/admin/keys/hf.ts")
    const { ConfigProvider } = await import("effect")
    const out = await Effect.runPromise(
      checkHFToken("t", fetcher).pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HF_ENDPOINT: "https://mirror.test//" } })))
      )
    )
    expect(seen).toEqual(["https://mirror.test/api/whoami-v2"])
    expect(out).toEqual({ name: null, role: null, state: "valid" })
  })
})
