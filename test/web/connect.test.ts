// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { saveAccess } from "../../src/auth/access.ts"
import * as Auth from "../../src/auth/auth.ts"
import * as Connect from "../../src/connect/Connect.ts"
import { CONNECT_PRESETS, NO_AUTH_KEY } from "../../src/web/connect.ts"
import { catalog } from "../runtime/llmtest.ts"
import {
  type APICall,
  CONNECT_MODEL_A,
  CONNECT_MODEL_B,
  answer,
  bodyJSON,
  connectUI,
  get,
  person,
  post
} from "./harness.ts"

/** fakeKeysAPI answers /_localbase/api-keys as the gateway does. */
class FakeKeysAPI {
  sent: Array<Record<string, unknown>> = []
  constructor(
    public secret = "",
    public fail = ""
  ) {}
  call: APICall = (p, method, path, _ct, body) => {
    if (path === "/_localbase/api-keys" && method === "POST") {
      if (p === undefined || !Auth.can(p, "keys:manage")) return answer(403, `{"error":{"message":"forbidden"}}`)
      this.sent.push(bodyJSON(body))
      if (this.fail !== "") return answer(400, `{"error":{"message":"${this.fail}"}}`)
      return answer(200, `{"key":{"id":"key_1"},"secret":"${this.secret}"}`)
    }
    return answer(200, "{}")
  }
}

const between = (body: string, a: string, b: string) => body.slice(body.indexOf(a), body.indexOf(b))

describe("connect", () => {
  test("shows each client's settings with the address and model", async () => {
    const u = await connectUI(person("models:read"), new FakeKeysAPI().call, "127.0.0.1:2273", CONNECT_MODEL_A)
    const w = await get(u, "/app/connect")
    expect(w.status).toBe(200)
    const body = w.body
    for (const want of [
      "Connect an app",
      "http://127.0.0.1:2273/v1",
      CONNECT_MODEL_A,
      Connect.KEY_TOKEN,
      "opencode",
      "Continue",
      "Cline",
      "Aider",
      "Zed",
      "goose",
      "Open WebUI",
      "Python (OpenAI SDK)",
      "JavaScript (OpenAI SDK)",
      "Codex CLI",
      "/openapi.json",
      `href="/app/connect"`,
      "js/connect.js"
    ])
      expect(body).toContain(want)
    let notRun = 0
    for (const c of Connect.clients({ baseURL: "http://127.0.0.1:2273/v1" })) if (!c.run) notRun += c.snippets.length
    expect(notRun).toBeGreaterThan(0)
    expect(body.split("data-not-run>Follows the client&#39;s docs, not run.").length - 1).toBe(notRun)
    const curl = between(body, `data-client="curl"`, `data-client="python"`)
    expect(curl).not.toContain("not run")
    expect(curl).not.toContain("Not run")
    expect(between(body, `data-client="zed"`, `data-client="goose"`)).toContain(">Not run<")
    expect(body).not.toContain(`hx-post="/app/connect/key"`)
    expect(body).toContain("local-base keys create --name my-app --scopes inference:chat,models:read")
    expect(body).toMatch(/data-client="curl" open/)
    expect(body).not.toMatch(/data-client="zed" open/)
    expect((await get(u, "/app/connect?client=zed")).body).toContain(`data-client="zed" open`)
    expect((await get(u, "/app/connect?client=%3Cb%3Eevil")).body).not.toContain("evil")
  })

  test("needs a signed-in person", async () => {
    const anon: Auth.Principal = { kind: "anonymous", id: "", name: "", permissions: [] }
    const u = await connectUI(anon, new FakeKeysAPI().call, "127.0.0.1:2273")
    expect((await get(u, "/app/connect")).status).toBe(303)
    const reader = await connectUI(person("inference:chat"), new FakeKeysAPI().call, "127.0.0.1:2273")
    expect((await get(reader, "/app/connect")).status).toBe(403)
  })

  test("works with no model installed", async () => {
    const u = await connectUI(person("models:read"), new FakeKeysAPI().call, "127.0.0.1:2273")
    const { body } = await get(u, "/app/connect")
    expect(body).toContain(Connect.MODEL_TOKEN)
    expect(body).toContain(`href="/app/models/get"`)
    const main = body.slice(body.indexOf(`id="connect-title"`))
    for (const s of (await catalog()).all()) expect([s.modelId, main.includes(s.modelId)]).toEqual([s.modelId, false])
  })

  test("takes only a listed model, client and address", async () => {
    const u = await connectUI(
      person("models:read"),
      new FakeKeysAPI().call,
      "127.0.0.1:2273",
      CONNECT_MODEL_A,
      CONNECT_MODEL_B
    )
    expect((await get(u, "/app/connect")).body).toContain(`name="model"`)
    const other = (await get(u, "/app/connect?model=" + CONNECT_MODEL_B)).body
    expect(other.includes(`\\"` + CONNECT_MODEL_B) || other.includes("&#34;" + CONNECT_MODEL_B)).toBe(true)
    const frag = await get(u, "/app/connect?model=" + CONNECT_MODEL_B, {
      "HX-Request": "true",
      "HX-Target": "connect-snippets"
    })
    expect(frag.status).toBe(200)
    expect(frag.body).not.toContain("<html")
    expect(frag.body).toContain(`id="connect-snippets"`)
    expect(frag.body).toContain(CONNECT_MODEL_B)
    const bad = (await get(u, "/app/connect?model=evil-model&base=https%3A%2F%2Fevil.example%2Fv1")).body
    expect(bad).not.toContain("evil-model")
    expect(bad).not.toContain("evil.example")
  })

  test("offers every address an app could use", async () => {
    const u = await connectUI(person("models:read"), new FakeKeysAPI().call, "0.0.0.0:2273")
    await Effect.runPromise(
      saveAccess(u.dir, {
        provider: {
          kind: "cloudflare-access",
          teamDomain: "team.cloudflareaccess.com",
          audience: "aud",
          registrations: []
        },
        origin: "https://gateway.example",
        permissions: []
      })
    )
    const body = (await get(u, "/app/connect")).body
    for (const want of [
      "http://127.0.0.1:2273/v1",
      "https://gateway.example/v1",
      "Cloudflare Access",
      "other addresses"
    ])
      expect(body).toContain(want)
    const pub = (await get(u, "/app/connect", { Host: "gateway.example", "X-Forwarded-Proto": "https" })).body
    expect(pub).toContain(`value="https://gateway.example/v1" selected`)
    const lan = (await get(u, "/app/connect", { Host: "192.168.1.5:2273" })).body
    expect(lan).toContain("This page&#39;s address")
    expect(lan).toContain(`value="http://192.168.1.5:2273/v1" selected`)
    expect((await get(u, "/app/connect", { Host: "localhost:2273" })).body).not.toContain("This page&#39;s address")
  })

  test("creates a key and fills it in once", async () => {
    const secret = "lb_connect_test_secret_0123456789"
    const api = new FakeKeysAPI(secret)
    const u = await connectUI(person("models:read", "keys:manage"), api.call, "127.0.0.1:2273", CONNECT_MODEL_A)
    const page = (await get(u, "/app/connect")).body
    expect(page).toContain(`hx-post="/app/connect/key"`)
    expect(page).toContain("Create a key for chat")
    const w = await post(u, "/app/connect/key", { preset: "chat" })
    expect(w.status).toBe(200)
    expect(api.sent.length).toBe(1)
    expect(api.sent[0]?.action).toBe("create")
    expect(api.sent[0]?.scopes).toEqual(["inference:chat", "models:read"])
    expect(api.sent[0]?.name).not.toBe("")
    expect(w.body).toContain("data-connect-secret>" + secret)
    expect(w.body).not.toContain(Connect.KEY_TOKEN)
    expect(w.body).not.toContain("<html")
    expect(w.body).toContain(`id="connect-body"`)
    expect(w.headers.get("Cache-Control")).toBe("no-store")
    expect((w.headers.get("HX-Push-Url") ?? "") + (w.headers.get("Location") ?? "")).not.toContain(secret)
    expect((await get(u, "/app/connect")).body).not.toContain(secret)
  })

  test("creates each preset with its scopes", async () => {
    const api = new FakeKeysAPI("lb_x")
    const u = await connectUI(person("models:read", "keys:manage"), api.call, "127.0.0.1:2273")
    for (const p of CONNECT_PRESETS) for (const s of p.Scopes) expect(Auth.DEFAULT_KEY_SCOPES).toContain(s)
    for (const p of CONNECT_PRESETS) {
      api.sent = []
      expect((await post(u, "/app/connect/key", { preset: p.ID, name: "My editor" })).status).toBe(200)
      expect(api.sent[0]?.scopes).toEqual([...p.Scopes])
      expect(api.sent[0]?.name).toBe("My editor")
    }
    api.sent = []
    expect((await post(u, "/app/connect/key", { preset: "everything" })).status).toBe(400)
    expect(api.sent.length).toBe(0)
  })

  test("refuses a key without the permission or a known preset", async () => {
    const secret = "lb_never_shown"
    const api = new FakeKeysAPI(secret)
    const reader = await connectUI(person("models:read"), api.call, "127.0.0.1:2273")
    expect((await post(reader, "/app/connect/key", { preset: "chat" })).status).toBe(403)
    expect(api.sent.length).toBe(0)
    const manager = await connectUI(person("models:read", "keys:manage"), api.call, "127.0.0.1:2273")
    expect((await post(manager, "/app/connect/key", { preset: "chat" }, { csrf: false })).status).toBe(403)
    expect(api.sent.length).toBe(0)
    api.fail = "The name is too long."
    const w = await post(manager, "/app/connect/key", { preset: "chat" })
    expect(w.status).toBe(200)
    expect(w.body).toContain("The name is too long.")
    expect(w.body).not.toContain(secret)
  })

  test("needs no key under --no-auth", async () => {
    const u = await connectUI(undefined, new FakeKeysAPI().call, "127.0.0.1:2273")
    const { body } = await get(u, "/app/connect")
    expect(body).toContain("without sign-in")
    expect(body).toContain(NO_AUTH_KEY)
    expect(body).not.toContain(`hx-post="/app/connect/key"`)
    expect(body).not.toContain(Connect.KEY_TOKEN)
  })
})
